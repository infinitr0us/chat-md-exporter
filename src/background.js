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
// conflicts with download managers such as IDM
// (updates/2026-09-20-idm-download-warning-investigation.md).

const CORE_FILES = ["src/options-defaults.js", "src/exporter-core.js"];
const CONTENT_FILE = "src/content-script.js";
const OFFSCREEN_DOCUMENT_URL = "offscreen.html";
const SESSION_DOWNLOADS_KEY = "activeDownloads";

// Must match CORE_VERSION in src/exporter-core.js (scripts/check-extension.js
// asserts this). Used to skip re-parsing the large core on repeat exports while
// still replacing a stale copy an older extension version left in an open tab.
const EXPECTED_CORE_VERSION = 4;

const pendingFilenames = new Map();
const downloadUrls = new Map();
const activeExports = new Set();
let creatingOffscreenDocument = null;
let filenameListenerRegistered = false;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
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

async function handleStartExport({ tabId }) {
  if (typeof tabId !== "number") {
    throw new Error("No target tab was provided.");
  }
  // A second export on the same tab would fight the first over the scroll
  // container. The popup guards its own button, but it can be closed and
  // reopened (or opened in another window) mid-export.
  if (activeExports.has(tabId)) {
    throw new Error("An export is already running for this tab.");
  }
  activeExports.add(tabId);
  try {
    await ensureScriptsInjected(tabId);

    const [execution] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => window.ChatMarkdownExporterContent.exportCurrentConversation(),
    });

    const result = execution && execution.result;
    if (!result || !result.markdown || !result.filename) {
      throw new Error("The page did not return an export result.");
    }

    const download = await downloadMarkdown({
      markdown: result.markdown,
      filename: result.filename,
      saveAs: result.saveAs,
    });

    return {
      messageCount: result.messageCount,
      warnings: result.warnings || [],
      byteLength: download.byteLength,
    };
  } finally {
    activeExports.delete(tabId);
  }
}

async function ensureScriptsInjected(tabId) {
  const [probe] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (expectedVersion) => {
      const core = window.ChatMarkdownExporter;
      return Boolean(core && core.__version === expectedVersion);
    },
    args: [EXPECTED_CORE_VERSION],
  });
  if (!probe || !probe.result) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: CORE_FILES,
    });
  }
  // The content script is small and its own CONTENT_VERSION guard replaces
  // stale copies, so inject it unconditionally.
  await chrome.scripting.executeScript({
    target: { tabId },
    files: [CONTENT_FILE],
  });
}

async function downloadMarkdown({ markdown, filename, saveAs }) {
  if (typeof markdown !== "string" || markdown.length === 0) {
    throw new Error("No markdown content was provided.");
  }
  if (typeof filename !== "string" || filename.length === 0) {
    throw new Error("No filename was provided.");
  }

  const url = await createBlobUrl(markdown);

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
      downloadId = await startDownload(url, fallbackFilename(), saveAs);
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

  await rememberDownload(downloadId, url);
  return { downloadId, byteLength: new TextEncoder().encode(markdown).length };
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

function fallbackFilename() {
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `chat-export-${timestamp}.md`;
}

// downloadId -> blob URL lives both in memory (fast path) and in
// chrome.storage.session so cleanup still works when Chrome has terminated and
// restarted the service worker (empty globals) while a download was in flight.
async function rememberDownload(downloadId, url) {
  downloadUrls.set(downloadId, url);
  try {
    const stored = await chrome.storage.session.get(SESSION_DOWNLOADS_KEY);
    const all = stored[SESSION_DOWNLOADS_KEY] || {};
    all[downloadId] = url;
    await chrome.storage.session.set({ [SESSION_DOWNLOADS_KEY]: all });
  } catch (_error) {
    // The in-memory map still covers the common case.
  }
}

async function cleanupDownload(downloadId) {
  let url = downloadUrls.get(downloadId) || null;
  downloadUrls.delete(downloadId);
  try {
    const stored = await chrome.storage.session.get(SESSION_DOWNLOADS_KEY);
    const all = stored[SESSION_DOWNLOADS_KEY] || {};
    if (!url && typeof all[downloadId] === "string") {
      url = all[downloadId];
    }
    if (downloadId in all) {
      delete all[downloadId];
      await chrome.storage.session.set({ [SESSION_DOWNLOADS_KEY]: all });
    }
  } catch (_error) {
    // Best effort — the offscreen document expires orphaned URLs on its own.
  }
  if (!url) {
    return;
  }
  forgetPendingFilename(url);
  await revokeBlobUrl(url);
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
    justification: "Create blob URLs for exporting large Markdown files.",
  });
  try {
    await creatingOffscreenDocument;
  } finally {
    // Clear even on failure so the next export can retry.
    creatingOffscreenDocument = null;
  }
}

async function createBlobUrl(markdown) {
  await ensureOffscreenDocument();
  const response = await chrome.runtime.sendMessage({ kind: "create-blob-url", markdown });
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
