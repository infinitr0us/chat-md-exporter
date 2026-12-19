// Orchestrates exports from the service worker so they survive the popup being
// closed mid-scan: the popup only sends "start-export" and (while open) renders
// progress; everything else happens here.
//
// Downloads use a blob: URL created in an offscreen document because MV3 service
// workers do not expose URL.createObjectURL, and very large exports exceed the
// practical limits of base64 data: URLs.
//
// Chrome has a quirk where the `filename` option to chrome.downloads.download is
// sometimes ignored (falling back to the localized default "Download.md" /
// "下载.md" / etc.). To guarantee our filename wins, we ALSO answer
// onDeterminingFilename for our own blob URLs. The listener is registered only
// while one of our downloads is pending: a permanently registered listener joins
// Chrome's filename arbitration for every download in the browser, which
// conflicts with download managers such as IDM (Chrome then showed a filename
// conflict warning between the two extensions).

const CORE_FILES = ["src/options-defaults.js", "src/exporter-core.js", "src/site-content.js"];
const CONTENT_FILE = "src/content-script.js";
// Runs in the page's own context (world "MAIN"): copies math sources that only the
// page's components hold (Kimi) onto the formula elements. See the file header.
const PAGE_MATH_FILE = "src/page-math-sources.js";
// Injected only for an HTML export: Markdown -> HTML, TeX -> MathML, and the page
// renderer (vendor/ holds pinned copies; see scripts/vendor-libs.js).
const HTML_FILES = [
  "vendor/markdown-it/markdown-it.min.js",
  "vendor/temml/temml.min.js",
  "vendor/temml/temml-assets.js",
  "src/html-export.js",
  "src/visual-replay.js",
];
const MIME_TYPES = { markdown: "text/markdown;charset=utf-8", html: "text/html;charset=utf-8" };
const OFFSCREEN_DOCUMENT_URL = "offscreen.html";
const SESSION_DOWNLOADS_KEY = "activeDownloads";
const DOWNLOAD_OUTCOME_TIMEOUT_MS = 4 * 60 * 1000;

// Must match CORE_VERSION in src/exporter-core.js (scripts/check-extension.js
// asserts this). Used to skip re-parsing the large core on repeat exports while
// still replacing a stale copy an older extension version left in an open tab.
const EXPECTED_CORE_VERSION = 18;
// Must match HTML_EXPORT_VERSION in src/html-export.js (checked the same way).
const EXPECTED_HTML_EXPORT_VERSION = 7;
// Must match REPLAY_VERSION in src/visual-replay.js (checked the same way).
const EXPECTED_REPLAY_VERSION = 4;
// Must match SITE_CONTENT_VERSION in src/site-content.js (checked the same way).
const EXPECTED_SITE_CONTENT_VERSION = 3;

const pendingFilenames = new Map();
const downloadUrls = new Map();
// tabId -> format of the export running there.
const activeExports = new Map();
let creatingOffscreenDocument = null;
let filenameListenerRegistered = false;
let sessionDownloadsQueue = Promise.resolve();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.kind === "capture-visual") {
    pictureVisibleArea(message, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error && error.message ? error.message : String(error) }));
    return true;
  }
  if (message && message.kind === "read-canvas-code") {
    readCanvasCode(message, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error && error.message ? error.message : String(error) }));
    return true;
  }
  if (message && message.kind === "replay-fetch") {
    fetchForReplay(message, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error && error.message ? error.message : String(error) }));
    return true;
  }
  if (!message || message.kind !== "start-export") {
    return false;
  }
  handleStartExport(message)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error && error.message ? error.message : String(error),
      });
    });
  return true;
});

// The listener stays registered until our download reaches a terminal state
// (cleanupDownload), never removed from inside this callback: removing it
// before Chrome processes the suggestion drops this extension's pending
// determiner, and the suggestion can then be discarded.
function onDeterminingFilename(downloadItem, suggest) {
  const filename = pendingFilenames.get(downloadItem.url);
  if (filename) {
    suggest({ filename, conflictAction: "uniquify" });
  } else {
    suggest();
  }
}

function rememberPendingFilename(url, filename) {
  pendingFilenames.set(url, filename);
  if (!filenameListenerRegistered) {
    chrome.downloads.onDeterminingFilename.addListener(onDeterminingFilename);
    filenameListenerRegistered = true;
  }
}

function forgetPendingFilename(url) {
  pendingFilenames.delete(url);
  if (pendingFilenames.size === 0 && filenameListenerRegistered) {
    chrome.downloads.onDeterminingFilename.removeListener(onDeterminingFilename);
    filenameListenerRegistered = false;
  }
}

// Once a download reaches a terminal state, drop our bookkeeping and revoke the
// blob URL so neither the bookkeeping nor the object URL leaks.
chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state) {
    return;
  }
  const state = delta.state.current;
  if (state === "complete" || state === "interrupted") {
    cleanupDownload(delta.id).catch(() => {});
  }
});
chrome.downloads.onErased.addListener((downloadId) => {
  cleanupDownload(downloadId).catch(() => {});
});

async function handleStartExport({ tabId, format: requestedFormat, page }) {
  if (typeof tabId !== "number") {
    throw new Error("No target tab was provided.");
  }
  const format = requestedFormat === "html" ? "html" : "markdown";
  // A second export on the same tab would fight the first over the scroll
  // container. The popup guards its own button, but it can be closed and
  // reopened (or opened in another window) mid-export.
  if (activeExports.has(tabId)) {
    throw new Error("An export is already running for this tab.");
  }
  activeExports.set(tabId, format);
  if (activeExports.size === 1) {
    watchTabActivations(true);
  }
  let execution;
  try {
    await ensureScriptsInjected(tabId, format);
    await copyPageMathSources(tabId);

    // The page's own explanation of a failure comes back as data: Chrome may
    // return no result at all for a rejected promise.
    [execution] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (exportFormat, expectedPage) => Promise.resolve()
        .then(() => window.ChatMarkdownExporterContent.exportCurrentConversation({ format: exportFormat, expectedPage }))
        .catch((error) => ({ failure: String((error && error.message) || error || "The export failed.") })),
      args: [format, typeof page === "string" ? page : ""],
    });
  } finally {
    activeExports.delete(tabId);
    if (activeExports.size === 0) {
      watchTabActivations(false);
    }
  }

  const result = execution && execution.result;
  if (result && typeof result.failure === "string") {
    throw new Error(result.failure);
  }
  if (!result || !result.content || !result.filename) {
    throw new Error("The page did not return an export result.");
  }

  const download = await downloadExport({
    content: result.content,
    format,
    filename: result.filename,
    saveAs: result.saveAs,
  });

  return {
    messageCount: result.messageCount,
    warnings: result.warnings || [],
    byteLength: download.byteLength,
    outcome: download.outcome,
    ...(download.reason ? { reason: download.reason } : {}),
  };
}

// A picture of one visual for the HTML export: a screenshot of the tab (the
// activeTab grant from the user's click allows it) cropped to the visual's box.
// Only for a tab whose export is running, and only while that tab is the one
// in view, since a screenshot shows whatever tab its window shows. Chrome
// allows two screenshots a second, across all tabs, so they take turns.
const CAPTURE_INTERVAL_MS = 600;
const MAX_PICTURE_SIDE = 2000;
let lastCaptureAt = 0;
let captureQueue = Promise.resolve();

// Tab switches while an export runs, per window: a screenshot taken across one
// may show another tab (one that a grant from an earlier click still lets us
// capture). A switch in another window does not matter.
const tabActivations = new Map();
function countTabActivation(info) {
  const windowId = info && info.windowId;
  tabActivations.set(windowId, (tabActivations.get(windowId) || 0) + 1);
}
function watchTabActivations(on) {
  const event = chrome.tabs && chrome.tabs.onActivated;
  if (!event) {
    return;
  }
  if (on) {
    event.addListener(countTabActivation);
  } else {
    event.removeListener(countTabActivation);
  }
}

function pictureVisibleArea(message, sender) {
  const run = captureQueue.then(() => pictureNow(message, sender));
  captureQueue = run.then(() => {}, () => {});
  return run;
}

async function pictureNow(message, sender) {
  const tab = sender && sender.tab;
  // Only the page itself (not a frame inside it) during an HTML export.
  const htmlExportRunning = () => activeExports.get(tab.id) === "html";
  if (!tab || typeof tab.id !== "number" || !htmlExportRunning() || (sender.frameId != null && sender.frameId !== 0)) {
    return { ok: false, reason: "no HTML export is running in this tab" };
  }
  const rect = message && message.rect;
  const viewport = message && message.viewport;
  if (!rect || !viewport || !(viewport.width > 0) || !(rect.width > 0) || !(rect.height > 0)) {
    return { ok: false, reason: "no area to picture" };
  }
  // The page the content script asked for: a request that waited in the
  // queue while the tab opened another conversation must not picture that
  // one. Without the tab's address (no access to it any more) there is no
  // picture either.
  const page = message && typeof message.page === "string" ? message.page : "";
  if (!page) {
    return { ok: false, reason: "no page to picture" };
  }
  const inView = async () => {
    const current = await chrome.tabs.get(tab.id);
    return current && current.active && htmlExportRunning() && pageOf(current.url) === page ? current : null;
  };
  if (!(await inView())) {
    return { ok: false, reason: "the tab is not in view" };
  }
  const wait = lastCaptureAt + CAPTURE_INTERVAL_MS - Date.now();
  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  // Again right before and right after the screenshot: the user can switch
  // tabs at any time, and captureVisibleTab takes the window's active tab.
  const current = await inView();
  if (!current) {
    return { ok: false, reason: "the tab is not in view" };
  }
  const activations = tabActivations.get(current.windowId) || 0;
  lastCaptureAt = Date.now();
  const shot = await chrome.tabs.captureVisibleTab(current.windowId, { format: "png" });
  const still = await inView();
  if ((tabActivations.get(current.windowId) || 0) !== activations || !still || still.windowId !== current.windowId) {
    return { ok: false, reason: "the tab changed while it was pictured" };
  }
  return { ok: true, dataUrl: await cropPicture(shot, rect, viewport) };
}

// A page's address without its query and fragment, as the content script
// gives it (location.origin + location.pathname).
function pageOf(url) {
  try {
    const parsed = new URL(String(url || ""));
    return parsed.origin + parsed.pathname;
  } catch (_error) {
    return "";
  }
}

// The screenshot is in device pixels; its width over the viewport's CSS width
// gives the scale (zoom and display scaling included). A box that does not fit
// the screenshot (the window was resized meanwhile) is an error, not a crop of
// whatever is there.
const PNG_SIZE_FOR_WEBP = 1536 * 1024;

async function cropPicture(shot, rect, viewport) {
  const numbers = [rect.left, rect.top, rect.width, rect.height, viewport.width, viewport.height];
  if (!numbers.every(Number.isFinite)) {
    throw new Error("the area to picture is not a number");
  }
  const bitmap = await createImageBitmap(await (await fetch(shot)).blob());
  try {
    const scale = bitmap.width / viewport.width;
    if (viewport.height > 0 && Math.abs(bitmap.height / viewport.height - scale) > scale * 0.05) {
      throw new Error("the window changed size while it was pictured");
    }
    const sx = Math.max(0, Math.round(rect.left * scale));
    const sy = Math.max(0, Math.round(rect.top * scale));
    const sw = Math.min(bitmap.width - sx, Math.round(rect.width * scale));
    const sh = Math.min(bitmap.height - sy, Math.round(rect.height * scale));
    if (sw < 8 || sh < 8) {
      throw new Error("the area to picture is outside the screenshot");
    }
    const factor = Math.min(1, MAX_PICTURE_SIDE / Math.max(sw, sh));
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(sw * factor)), Math.max(1, Math.round(sh * factor)));
    canvas.getContext("2d").drawImage(bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    // PNG keeps a chart's lines and text sharp; a picture that comes out large
    // (a photo-like app) is kept as WebP when that is smaller.
    let blob = await canvas.convertToBlob({ type: "image/png" });
    let type = "image/png";
    if (blob.size > PNG_SIZE_FOR_WEBP) {
      try {
        const webp = await canvas.convertToBlob({ type: "image/webp", quality: 0.92 });
        if (webp && webp.type === "image/webp" && webp.size < blob.size) {
          blob = webp;
          type = "image/webp";
        }
      } catch (_error) {
        // the PNG stands
      }
    }
    return `data:${type};base64,${bytesToBase64(new Uint8Array(await blob.arrayBuffer()))}`;
  } finally {
    if (typeof bitmap.close === "function") {
      bitmap.close();
    }
  }
}

// The interactive versions of visuals: only for the page itself (not a frame
// inside it), while an HTML export runs in its tab.
function htmlExportTab(sender) {
  const tab = sender && sender.tab;
  if (!tab || typeof tab.id !== "number" || activeExports.get(tab.id) !== "html") {
    return null;
  }
  return sender.frameId == null || sender.frameId === 0 ? tab : null;
}

// Gemini keeps a Canvas app's file in its code editor (Monaco), which only the
// page's own scripts can reach, so this runs in the page's context (world
// "MAIN") and returns the file and language of the editor inside the visual's
// chip. An oversize file is refused here, before it crosses into the extension.
const VISUAL_KEY_ATTRIBUTE = "data-chat-exporter-visual";
const MAX_CANVAS_CODE_CHARS = 2 * 1024 * 1024;

function canvasCodeInPage(attribute, key, maxChars, expectedTitle) {
  const chip = document.querySelector(`[${attribute}="${key}"]`);
  const monaco = window.monaco;
  if (!chip || !monaco || !monaco.editor || typeof monaco.editor.getEditors !== "function") {
    return null;
  }
  // Still the visual the export pictured: the same title (as the content
  // script's geminiChipTitle reads it).
  const comparable = (text) => String(text || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const titleNode = chip.querySelector(".title") || chip.querySelector("[data-test-id*='title']");
  const frame = chip.querySelector("iframe");
  const title = (titleNode && titleNode.textContent) || (frame && frame.getAttribute("title")) || "";
  if (typeof expectedTitle === "string" && comparable(title) !== comparable(expectedTitle)) {
    return null;
  }
  for (const editor of monaco.editor.getEditors()) {
    const node = editor && typeof editor.getContainerDomNode === "function" ? editor.getContainerDomNode() : null;
    const model = node && chip.contains(node) && typeof editor.getModel === "function" ? editor.getModel() : null;
    if (model && typeof model.getValueLength === "function" && model.getValueLength() > maxChars) {
      return null;
    }
    if (model && typeof model.getValue === "function") {
      const code = String(model.getValue());
      const language = typeof model.getLanguageId === "function" ? String(model.getLanguageId() || "") : "";
      return code.length <= maxChars ? { code, language } : null;
    }
  }
  return null;
}

async function readCanvasCode(message, sender) {
  const tab = htmlExportTab(sender);
  const key = String((message && message.key) || "");
  let page = null;
  try {
    page = new URL(sender.url || tab.url || "");
  } catch (_error) {
    page = null;
  }
  if (!tab || !page || page.protocol !== "https:" || page.hostname !== "gemini.google.com" || !/^[A-Za-z0-9_-]{1,80}$/.test(key)) {
    return { ok: false, reason: "not a Gemini export" };
  }
  const [execution] = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    world: "MAIN",
    func: canvasCodeInPage,
    args: [VISUAL_KEY_ATTRIBUTE, key, MAX_CANVAS_CODE_CHARS, typeof message.title === "string" ? message.title.slice(0, 500) : null],
  });
  const result = execution && execution.result;
  const code = result && typeof result.code === "string" ? result.code : "";
  return code.trim() && code.length <= MAX_CANVAS_CODE_CHARS
    ? { ok: true, code, language: typeof result.language === "string" ? result.language.slice(0, 40) : "" }
    : { ok: false, reason: "no code" };
}

// The offline option of the interactive versions: a library (text) or a font
// (data: address) from a public library CDN, without cookies or referrer. Only
// these hosts, also after a redirect: the address comes from the visual's code.
// They allow it (CORS); cdn.tailwindcss.com does not, so the options page asks
// for its optional host permission. The body is read with a byte cap, and the
// final address is returned (a stylesheet's relative URLs resolve against it).
const LIBRARY_HOSTS = new Set([
  "cdnjs.cloudflare.com", "cdn.jsdelivr.net", "unpkg.com", "esm.sh", "fonts.googleapis.com", "fonts.gstatic.com",
  "cdn.tailwindcss.com", "code.jquery.com", "ajax.googleapis.com", "cdn.plot.ly", "d3js.org", "cdn.skypack.dev",
]);
const REPLAY_FETCH_LIMITS = { text: 6 * 1024 * 1024, dataUrl: 2 * 1024 * 1024 };
const REPLAY_FETCH_TIMEOUT_MS = 20000;
const FONT_TYPES = { woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf", otf: "font/otf" };

function libraryAddress(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" && LIBRARY_HOSTS.has(url.hostname) && !url.username && !url.password ? url : null;
  } catch (_error) {
    return null;
  }
}

async function fetchForReplay(message, sender) {
  if (!htmlExportTab(sender)) {
    return { ok: false, reason: "no HTML export is running in this tab" };
  }
  const url = libraryAddress(message && message.url);
  if (!url) {
    return { ok: false, reason: "not a library address" };
  }
  const as = message.as === "dataUrl" ? "dataUrl" : "text";
  const fontType = FONT_TYPES[((/\.(woff2?|ttf|otf)$/i.exec(url.pathname) || [])[1] || "").toLowerCase()];
  if (as === "dataUrl" && !fontType) {
    return { ok: false, reason: "not a font" };
  }
  const limit = REPLAY_FETCH_LIMITS[as];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPLAY_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url.href, { credentials: "omit", referrerPolicy: "no-referrer", signal: controller.signal });
    const finalUrl = libraryAddress(response.url || url.href);
    if (!finalUrl) {
      return { ok: false, reason: "redirected away from the library hosts" };
    }
    if (!response.ok) {
      return { ok: false, reason: `HTTP ${response.status}` };
    }
    if (Number(response.headers.get("content-length")) > limit) {
      return { ok: false, reason: "too large" };
    }
    const bytes = await readCapped(response, limit);
    if (!bytes) {
      controller.abort();
      return { ok: false, reason: "too large" };
    }
    return as === "text"
      ? { ok: true, text: new TextDecoder().decode(bytes), url: finalUrl.href }
      : { ok: true, dataUrl: `data:${fontType};base64,${bytesToBase64(bytes)}`, url: finalUrl.href };
  } catch (error) {
    return { ok: false, reason: error && error.name === "AbortError" ? "timed out" : String((error && error.message) || error) };
  } finally {
    clearTimeout(timer);
  }
}

// The body's bytes, or null as soon as they pass the limit.
async function readCapped(response, limit) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.length > limit ? null : bytes;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      try {
        await reader.cancel();
      } catch (_error) {
        // already closing
      }
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

async function ensureScriptsInjected(tabId, format = "markdown") {
  const [probe] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (expectedVersion, expectedHtmlVersion, expectedReplayVersion, expectedSiteContentVersion) => {
      const core = window.ChatMarkdownExporter;
      const siteContent = window.ChatMarkdownExporterSiteContent;
      const html = window.ChatMarkdownExporterHtml;
      const replay = window.ChatMarkdownExporterReplay;
      return {
        core: Boolean(core && core.__version === expectedVersion && siteContent && siteContent.__version === expectedSiteContentVersion),
        html: Boolean(
          html && html.__version === expectedHtmlVersion &&
          replay && replay.__version === expectedReplayVersion &&
          typeof window.markdownit === "function" && window.temml && window.ChatMarkdownExporterTemmlAssets,
        ),
      };
    },
    args: [EXPECTED_CORE_VERSION, EXPECTED_HTML_EXPORT_VERSION, EXPECTED_REPLAY_VERSION, EXPECTED_SITE_CONTENT_VERSION],
  });
  const loaded = (probe && probe.result) || {};
  if (!loaded.core) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: CORE_FILES,
    });
  }
  // About 300 KB of libraries: only for HTML exports, once per tab.
  if (format === "html" && !loaded.html) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: HTML_FILES,
    });
  }
  // The content script is small and its own CONTENT_VERSION guard replaces
  // stale copies, so inject it unconditionally.
  await chrome.scripting.executeScript({
    target: { tabId },
    files: [CONTENT_FILE],
  });
}

async function copyPageMathSources(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      files: [PAGE_MATH_FILE],
    });
  } catch (_error) {
    // Best effort: without it, formulas whose TeX only the page's components
    // hold are exported as flattened text with a warning, as before.
  }
}

async function downloadExport({ content, format = "markdown", filename, saveAs }) {
  if (typeof content !== "string" || content.length === 0) {
    throw new Error("No export content was provided.");
  }
  if (typeof filename !== "string" || filename.length === 0) {
    throw new Error("No filename was provided.");
  }

  const url = await createBlobUrl(content, MIME_TYPES[format] || MIME_TYPES.markdown);

  let downloadId;
  try {
    try {
      downloadId = await startDownload(url, filename, saveAs);
    } catch (error) {
      // Chrome rejects names that fail its portability rules. The core sanitizes
      // for those, but a rule we missed must not cost the user the export.
      if (!/invalid filename/i.test(String(error && error.message))) {
        throw error;
      }
      downloadId = await startDownload(url, fallbackFilename(format), saveAs);
    }
  } catch (error) {
    forgetPendingFilename(url);
    await revokeBlobUrl(url);
    throw error;
  }
  if (typeof downloadId !== "number") {
    forgetPendingFilename(url);
    await revokeBlobUrl(url);
    throw new Error("Chrome did not start the download.");
  }

  // Listen before the asynchronous bookkeeping, so a download that finishes (or
  // finishes and is erased) in the meantime is not misread from a later search.
  const outcomePromise = waitForDownloadOutcome(downloadId);
  if (saveAs !== false) {
    notifyPopup({ phase: "saving" });
  }
  await rememberDownload(downloadId, url);
  const outcome = await outcomePromise;
  if (outcome.outcome !== "pending") {
    // The permanent listener already cleaned up unless the terminal state came
    // before rememberDownload; cleanupDownload finds nothing the second time.
    await cleanupDownload(downloadId);
  }
  return { downloadId, byteLength: new TextEncoder().encode(content).length, ...outcome };
}

// Best effort: the popup may be closed (the Save As dialog often closes it).
function notifyPopup(info) {
  try {
    Promise.resolve(chrome.runtime.sendMessage({ kind: "export-progress", info })).catch(() => {});
  } catch (_error) {
    // No receiver; nothing to report to.
  }
}

function waitForDownloadOutcome(downloadId) {
  return new Promise((resolve) => {
    let settled = false;
    let terminalStateSeen = false;
    const timer = setTimeout(() => finish({ outcome: "pending" }), DOWNLOAD_OUTCOME_TIMEOUT_MS);

    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
      chrome.downloads.onErased.removeListener(onErased);
      resolve(result);
    }

    async function observe(state, error) {
      if (settled || terminalStateSeen || (state !== "complete" && state !== "interrupted")) return;
      terminalStateSeen = true;
      if (state === "complete") {
        finish({ outcome: "saved" });
        return;
      }
      let reason = error;
      if (!reason) {
        try {
          const [item] = await chrome.downloads.search({ id: downloadId });
          // Gone along with its interruption: the same signal as an erase
          // before any terminal state, which is how a cancelled Save As can look.
          reason = item ? item.error : "USER_CANCELED";
        } catch (_error) {
          // An interruption is still a failure if Chrome cannot supply its reason.
        }
      }
      finish(reason === "USER_CANCELED"
        ? { outcome: "cancelled" }
        : { outcome: "failed", reason: reason || "UNKNOWN" });
    }

    function onChanged(delta) {
      if (delta.id === downloadId && delta.state) {
        observe(delta.state.current, delta.error && delta.error.current);
      }
    }

    function onErased(id) {
      if (id === downloadId && !terminalStateSeen) finish({ outcome: "cancelled" });
    }

    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.onErased.addListener(onErased);
    chrome.downloads.search({ id: downloadId }).then((items) => {
      if (settled || terminalStateSeen) return;
      if (items.length === 0) {
        // An id returned by download() that is already gone was erased before listening.
        finish({ outcome: "cancelled" });
      } else {
        observe(items[0].state, items[0].error);
      }
    }).catch(() => {
      // Keep listening if the initial lookup fails; the timeout remains neutral.
    });
  });
}

function startDownload(url, filename, saveAs) {
  rememberPendingFilename(url, filename);
  return chrome.downloads.download({
    url,
    filename,
    saveAs: saveAs !== false,
    conflictAction: "uniquify",
  });
}

function fallbackFilename(format = "markdown") {
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `chat-export-${timestamp}.${format === "html" ? "html" : "md"}`;
}

// downloadId -> blob URL lives both in memory (fast path) and in
// chrome.storage.session so cleanup still works when Chrome has terminated and
// restarted the service worker (empty globals) while a download was in flight.
async function rememberDownload(downloadId, url) {
  downloadUrls.set(downloadId, url);
  try {
    await updateSessionDownloads((all) => {
      all[downloadId] = url;
      return true;
    });
  } catch (_error) {
    // The in-memory map still covers the common case.
  }
}

async function cleanupDownload(downloadId) {
  let url = downloadUrls.get(downloadId) || null;
  downloadUrls.delete(downloadId);
  try {
    await updateSessionDownloads((all) => {
      if (!url && typeof all[downloadId] === "string") {
        url = all[downloadId];
      }
      if (!(downloadId in all)) {
        return false;
      }
      delete all[downloadId];
      return true;
    });
  } catch (_error) {
    // Best effort — the offscreen document expires orphaned URLs on its own.
  }
  if (!url) {
    return;
  }
  forgetPendingFilename(url);
  await revokeBlobUrl(url);
}

// storage.session has no atomic update, and concurrent downloads each read,
// change and write the whole map: run those cycles one at a time so one cannot
// restore an entry another has just deleted. `change` returns whether to write.
function updateSessionDownloads(change) {
  const run = sessionDownloadsQueue.then(async () => {
    const stored = await chrome.storage.session.get(SESSION_DOWNLOADS_KEY);
    const all = stored[SESSION_DOWNLOADS_KEY] || {};
    if (change(all)) {
      await chrome.storage.session.set({ [SESSION_DOWNLOADS_KEY]: all });
    }
  });
  sessionDownloadsQueue = run.catch(() => {});
  return run;
}

async function ensureOffscreenDocument() {
  // chrome.runtime.getContexts is the documented existence check for Chrome
  // 116+; chrome.offscreen.hasDocument only exists in Chrome 150+.
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_URL);
  const existing = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl],
  });
  if (existing.length > 0) {
    return;
  }

  // Documented concurrency pattern: concurrent callers share one creation
  // promise instead of racing createDocument and pattern-matching the error.
  if (creatingOffscreenDocument) {
    await creatingOffscreenDocument;
    return;
  }
  creatingOffscreenDocument = chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_URL,
    reasons: ["BLOBS"],
    justification: "Create blob URLs for exporting large Markdown and HTML files.",
  });
  try {
    await creatingOffscreenDocument;
  } finally {
    // Clear even on failure so the next export can retry.
    creatingOffscreenDocument = null;
  }
}

async function createBlobUrl(content, mimeType) {
  await ensureOffscreenDocument();
  const response = await chrome.runtime.sendMessage({ kind: "create-blob-url", content, mimeType });
  if (!response || !response.url) {
    throw new Error("Could not create a blob URL for the export.");
  }
  return response.url;
}

async function revokeBlobUrl(url) {
  try {
    await chrome.runtime.sendMessage({ kind: "revoke-blob-url", url });
  } catch (_error) {
    // The offscreen document may already be gone; the URL dies with it.
  }
}
