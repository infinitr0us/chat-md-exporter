(function installChatMarkdownExporterContent() {
  // Bump CONTENT_VERSION whenever this file changes (in a build that leaves your
  // machine), so a stale copy left in a previously opened chat tab is replaced
  // on the next export. tests/content-script.test.js pins the value.
  const CONTENT_VERSION = 14;
  // How long the top of the history must stay unchanged before scanning down.
  // Gemini renders only the latest turns and prepends older ones once the list
  // reaches the top; the others load everything up front but get a short grace
  // period in case that changes.
  const TOP_SETTLE_MS = { gemini: 2500 };
  const DEFAULT_TOP_SETTLE_MS = 700;
  // The HTML export's pictures together (base64 characters), well below the
  // 64 MiB Chrome allows one message to carry with the rest of the page; and
  // the whole export (UTF-8 bytes), with room for the message's own overhead.
  const PICTURE_BUDGET_CHARS = 24 * 1024 * 1024;
  const MAX_EXPORT_BYTES = 56 * 1024 * 1024;
  // Libraries saved into the interactive versions (the offline option): each
  // frame holds its own copy, so the total is capped, and so is one document.
  const EMBED_BUDGET_CHARS = 16 * 1024 * 1024;
  const EMBED_DOCUMENT_CHARS = 8 * 1024 * 1024;
  // Requests for the offline option: libraries (scripts, stylesheets) and
  // fonts counted apart, so a stylesheet's many font files cannot use up the
  // libraries' share (one Google Fonts sheet had 46).
  const MAX_LIBRARY_FETCHES = 60;
  const MAX_FONT_FETCHES = 400;
  const LIBRARY_CACHE_CHARS = 32 * 1024 * 1024;
  // All interactive versions together (their frames' documents, base64).
  const REPLAY_BUDGET_CHARS = 24 * 1024 * 1024;
  const REPLAY_HEIGHT_SLACK = 16;
  const CHART_TEXT_HEIGHT = 100;
  // Reading the sources: one request, and all of it.
  const FETCH_TIMEOUT_MS = 15000;
  const GATHER_DEADLINE_MS = 60000;
  // Gemini: the Code view coming up, then its editor filling.
  const CODE_VIEW_WAIT_MS = 8000;
  const EDITOR_FILL_WAIT_MS = 3000;
  // The content behind cards (src/site-content.js): read within this time;
  // ChatGPT's files up to this many, each up to this size, those saved in an
  // HTML export (binary ones, base64) up to this total.
  const CONTENT_DEADLINE_MS = 45000;
  const MAX_FILES = 40;
  const MAX_FILE_BYTES = 8 * 1024 * 1024;
  const FILE_BUDGET_CHARS = 16 * 1024 * 1024;
  // Images stored in an HTML export (base64): their total, each one's size,
  // how many are looked at, and how many may be pictured from a screenshot
  // (each one scrolls the page), from a displayed size of this many pixels.
  const IMAGE_BUDGET_CHARS = 20 * 1024 * 1024;
  const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
  const MAX_IMAGES = 300;
  const MAX_PICTURED_IMAGES = 40;
  const MIN_PICTURED_IMAGE = 48;
  const IMAGE_DEADLINE_MS = 60000;
  // What a reader is told under each kind of interactive version.
  const REPLAY_NOTES = {
    claude: "Styled after Claude's page; a button that would send a message to Claude shows the message instead.",
    chatgpt: "Redrawn from the chart's data with Chart.js, so it looks a little different from ChatGPT's chart.",
    gemini: "Parts that need Gemini itself (asking it something) do not work here.",
  };
  // A web page artifact runs as the page the conversation published.
  const PAGE_NOTE = "The page as the conversation published it; parts that need Claude itself do not work here.";
  const PAGE_HEIGHT = 640;

  function byteLength(text) {
    try {
      return new Blob([text]).size;
    } catch (_error) {
      return String(text).length * 3;
    }
  }
  const existing = window.ChatMarkdownExporterContent;
  if (existing && existing.__version === CONTENT_VERSION) {
    return;
  }

  window.ChatMarkdownExporterContent = {
    __version: CONTENT_VERSION,
    // format "markdown" (the default) or "html"; the HTML export also needs
    // src/html-export.js and its libraries, which the worker injects for it.
    async exportCurrentConversation(request = {}) {
      const core = window.ChatMarkdownExporter;
      if (!core) {
        throw new Error("Exporter core was not loaded.");
      }
      const format = request && request.format === "html" ? "html" : "markdown";
      const htmlExport = window.ChatMarkdownExporterHtml;
      if (format === "html" && !htmlExport) {
        throw new Error("The HTML exporter was not loaded.");
      }

      // The export belongs to the conversation it started on: opening another
      // chat in this tab meanwhile would mix the two (Codex reviews 2026-12-02
      // and 2026-12-03). Its address is taken before anything waits; any
      // change of path is remembered (navigating away and back does not undo
      // it), no picture is taken and no data read once it changed, and the
      // export stops. The popup names the page it was opened on: another
      // chat opened while the scripts were injected is not exported either.
      const expectedPage = request && typeof request.expectedPage === "string" ? request.expectedPage : "";
      if (expectedPage && `${location.origin}${location.pathname}` !== expectedPage) {
        throw navigatedAwayError();
      }
      const startPath = location.pathname;
      const site = core.detectSite(location.href);
      const siteId = site ? site.id : "";
      const conversationId = conversationIdFromPath(siteId, startPath);
      let navigatedAway = false;
      const sameConversation = () => {
        if (location.pathname !== startPath) {
          navigatedAway = true;
        }
        return !navigatedAway;
      };
      const stopWatching = watchNavigation(sameConversation);
      try {
        const options = await loadOptions();

        // The HTML export pictures each visual (chart, diagram, app) as the page
        // shows it, by visual key; the Markdown export never scrolls to them.
        // The pictures travel inside the export, so their total is capped below
        // Chrome's message size limit (and the whole export is checked below).
        // Each key is charged for its latest picture only.
        const budget = { charges: new Map(), overflow: new Set() };
        if (!sameConversation()) {
          throw navigatedAwayError();
        }
        const captureVisual = format === "html" && typeof core.visualPictureElement === "function"
          ? (element, key) => (sameConversation() ? pictureVisual(core, element, key, budget, sameConversation) : Promise.resolve(null))
          : undefined;

        // collectVirtualizedConversation restores the scroll position itself,
        // including when capture fails midway. The pass budget scales with the
        // conversation's height, so no fixed maxPasses is passed.
        let collected;
        try {
          collected = await core.collectVirtualizedConversation({
            document,
            window,
            delayMs: 220,
            stableSteps: 2,
            topSettleMs: TOP_SETTLE_MS[siteId] != null ? TOP_SETTLE_MS[siteId] : DEFAULT_TOP_SETTLE_MS,
            restorePosition: true,
            captureVisual,
            // Visuals the export leaves out (a thinking panel) are not pictured.
            includeThinking: options.includeThinking,
            onProgress: sendProgress,
            // Another conversation opened: the scan stops where it is.
            shouldStop: () => !sameConversation(),
          });
        } catch (error) {
          if (!sameConversation()) {
            throw navigatedAwayError();
          }
          throw error;
        }
        if (!sameConversation()) {
          throw navigatedAwayError();
        }

        // What the cards stand for (artifacts, generated files) and the places of
        // a map, from the site's own conversation data: both formats.
        const supplements = await gatherSupplements({
          core,
          siteId,
          format,
          snapshots: collected.snapshots,
          sameConversation,
          conversationId,
        });
        if (!sameConversation()) {
          throw navigatedAwayError();
        }

        // Timestamp after the scan so the filename/metadata reflect when the
        // export actually completed, not when the (possibly long) scroll began.
        const exportedAt = new Date();

        const conversation = core.extractConversation(document, {
          title: document.title,
          url: location.href,
          snapshots: collected.snapshots,
          captureStats: collected.stats,
          includeThinking: options.includeThinking,
          boldTurnLabels: options.boldTurnLabels,
          target: format,
          ...(supplements ? { supplements } : {}),
        });
        let content;
        let warnings = conversation.warnings;
        if (format === "html") {
          const pictures = { ...(collected.pictures || {}) };
          // Interactive versions (by visual key), after the pictures: reading a
          // Gemini app's code switches its view, which must not be pictured.
          let replays = {};
          const replayWarnings = [];
          if (options.interactiveVisuals !== false && window.ChatMarkdownExporterReplay) {
            sendProgress({ phase: "replays" });
            const gathered = await gatherReplays({
              core,
              conversation,
              siteId,
              pictures,
              embed: options.embedVisualLibraries === true,
              sameConversation,
              conversationId,
            });
            replays = gathered.replays;
            replayWarnings.push(...gathered.warnings);
            if (!sameConversation()) {
              throw navigatedAwayError();
            }
          }
          // The conversation's images, stored in the file so that they still
          // show later and offline (a blob: image only lives as long as the page).
          sendProgress({ phase: "images" });
          const gatheredImages = await gatherImages(core, (conversation.htmlTokens && conversation.htmlTokens.images) || [], sameConversation);
          const images = gatheredImages.images;
          replayWarnings.push(...gatheredImages.warnings);
          if (!sameConversation()) {
            throw navigatedAwayError();
          }
          // The export travels to the worker and on to the download in single
          // messages, so it has to fit Chrome's size limit. Every render
          // carries the warnings about what was left out, so the size measured
          // is the size of the page that is saved.
          let omitContentDownloads = false;
          let omitContentText = false;
          let downloadsLeftOut = 0;
          let textsLeftOut = 0;
          const tooLarge = new Set();
          const replaysLeftOut = new Set();
          const webImagesLeftOut = new Set();
          const blobImagesLeftOut = new Set();
          const sizeNotes = () => {
            const notes = [];
            if (webImagesLeftOut.size > 0) {
              const one = webImagesLeftOut.size === 1;
              notes.push(`${webImagesLeftOut.size} image${one ? " was" : "s were"} not stored in the file to keep the export within Chrome's size limit; ${one ? "it loads" : "they load"} from the web when the page is opened, where ${one ? "it is" : "they are"} still available.`);
            }
            if (blobImagesLeftOut.size > 0) {
              notes.push(blobImagesLeftOut.size === 1
                ? "1 image that only existed in the open page (an upload or a generated image) was left out to keep the export within Chrome's size limit; it is shown by its description."
                : `${blobImagesLeftOut.size} images that only existed in the open page (uploads or generated images) were left out to keep the export within Chrome's size limit; they are shown by their descriptions.`);
            }
            const picturesLeftOut = new Set([...budget.overflow, ...tooLarge].filter((key) => !pictures[key]));
            if (picturesLeftOut.size > 0) {
              const one = picturesLeftOut.size === 1;
              notes.push(`${picturesLeftOut.size} picture${one ? " was" : "s were"} left out to keep the export within Chrome's size limit; ${one ? "its visual is" : "their visuals are"} shown as labelled boxes.`);
            }
            if (replaysLeftOut.size > 0) {
              notes.push(`${replaysLeftOut.size} interactive version${replaysLeftOut.size === 1 ? " was" : "s were"} left out to keep the export within Chrome's size limit.`);
            }
            if (downloadsLeftOut > 0) {
              notes.push(downloadsLeftOut === 1
                ? "The downloadable copy of 1 file was left out to keep the export within Chrome's size limit."
                : `The downloadable copies of ${downloadsLeftOut} files were left out to keep the export within Chrome's size limit.`);
            }
            if (textsLeftOut > 0) {
              notes.push(textsLeftOut === 1
                ? "The content of 1 artifact or file was left out to keep the export within Chrome's size limit."
                : `The content of ${textsLeftOut} artifacts or files was left out to keep the export within Chrome's size limit.`);
            }
            return notes;
          };
          const render = () => {
            const extra = [...replayWarnings, ...sizeNotes()];
            return htmlExport.serializeHtml(
              extra.length > 0 ? { ...conversation, warnings: [...conversation.warnings, ...extra] } : conversation,
              {
                exportedAt: exportedAt.toISOString(),
                generator: `Chat Markdown Exporter ${extensionVersion()}`.trim(),
                visualImages: pictures,
                visualReplays: replays,
                images,
                ...(omitContentDownloads ? { omitContentDownloads: true } : {}),
                ...(omitContentText ? { omitContentText: true } : {}),
              },
            );
          };
          // The size that counts is the export's size in the message that
          // carries it (JSON, where quotes and backslashes take two bytes).
          const exportSize = (result) => byteLength(JSON.stringify(result.html));
          const tooBig = (result) => exportSize(result) > MAX_EXPORT_BYTES;
          let rendered = render();
          // First the largest pictures, images and interactive versions, until
          // it fits, keeping page-only (blob:) images for last: a web image
          // still loads from its address when the page is opened.
          const sizeOf = (item) => (item.kind === "picture" ? pictures[item.key].dataUrl.length
            : item.kind === "image" ? images[item.key].dataUrl.length : replays[item.key].poster.length);
          const isBlobImage = (item) => item.kind === "image" && /^blob:/i.test(item.key);
          const media = () => [
            ...Object.keys(pictures).map((key) => ({ key, kind: "picture" })),
            ...Object.keys(images).map((key) => ({ key, kind: "image" })),
            ...Object.keys(replays).map((key) => ({ key, kind: "replay" })),
          ].sort((a, b) => Number(isBlobImage(a)) - Number(isBlobImage(b)) || sizeOf(b) - sizeOf(a));
          const leaveOut = (item) => {
            if (item.kind === "picture") {
              tooLarge.add(item.key);
              delete pictures[item.key];
            } else if (item.kind === "image") {
              if (isBlobImage(item)) {
                blobImagesLeftOut.add(item.key);
              } else {
                webImagesLeftOut.add(item.key);
              }
              delete images[item.key];
            } else {
              replaysLeftOut.add(item.key);
              delete replays[item.key];
            }
          };
          for (let round = 0; round < 8; round += 1) {
            const excess = exportSize(rendered) - MAX_EXPORT_BYTES;
            const largest = media();
            if (excess <= 0 || largest.length === 0) {
              break;
            }
            let freed = 0;
            for (const item of largest) {
              freed += sizeOf(item);
              leaveOut(item);
              if (freed > excess) {
                break;
              }
            }
            rendered = render();
          }
          // Leaving out one item at a time may free little (a web image whose
          // address is as long as its stored copy): before any card content,
          // the rest of them go at once.
          if (tooBig(rendered) && media().length > 0) {
            media().forEach(leaveOut);
            rendered = render();
          }
          // Then the cards' download copies, and then their content, but only
          // when the export has some (the counts come from the render itself).
          if (tooBig(rendered) && rendered.stats && rendered.stats.contentDownloads > 0) {
            downloadsLeftOut = rendered.stats.contentDownloads;
            omitContentDownloads = true;
            rendered = render();
          }
          if (tooBig(rendered) && rendered.stats && rendered.stats.contentTexts > 0) {
            textsLeftOut = rendered.stats.contentTexts;
            omitContentText = true;
            rendered = render();
          }
          if (tooBig(rendered)) {
            const megabytes = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
            throw new Error(`The conversation is too large to export as one HTML file (${megabytes(exportSize(rendered))}; Chrome's limit for the export is ${megabytes(MAX_EXPORT_BYTES)}), even without its pictures, images, interactive versions and the content of its artifacts and files. Export it as Markdown instead.`);
          }
          content = rendered.html;
          warnings = rendered.warnings;
        } else {
          content = core.serializeMarkdown(conversation, {
            exportedAt: exportedAt.toISOString(),
          });
        }
        const filename = core.createFilename(
          conversation.title,
          conversation.site.id,
          exportedAt,
          options.filenameTemplate,
          format,
        );

        return {
          filename,
          format,
          content,
          messageCount: conversation.messages.length,
          warnings,
          stats: collected.stats,
          saveAs: options.saveAs,
        };
      } finally {
        stopWatching();
      }
    },
  };

  function navigatedAwayError() {
    return new Error("Another conversation was opened in this tab during the export, so nothing was saved. Export again and stay on the conversation until it finishes.");
  }

  // A site opens another conversation with history.pushState, which fires no
  // event in a content script; the Navigation API's currententrychange does
  // where Chrome has it, and a short poll covers the rest, so that a quick
  // switch to another chat and back is noticed too.
  const NAVIGATION_POLL_MS = 100;

  function watchNavigation(check) {
    const onChange = () => {
      check();
    };
    window.addEventListener("popstate", onChange);
    const navigation = window.navigation;
    const listens = Boolean(navigation && typeof navigation.addEventListener === "function");
    if (listens) {
      navigation.addEventListener("currententrychange", onChange);
    }
    const timer = setInterval(onChange, NAVIGATION_POLL_MS);
    return () => {
      clearInterval(timer);
      window.removeEventListener("popstate", onChange);
      if (listens) {
        navigation.removeEventListener("currententrychange", onChange);
      }
    };
  }

  function sendProgress(info) {
    try {
      // The promise rejects when nobody is listening; progress is best effort.
      Promise.resolve(chrome.runtime.sendMessage({ kind: "export-progress", info })).catch(() => {});
    } catch (_error) {
      // extension context gone (e.g. reloaded mid-export)
    }
  }

  // The worker's answer, or null; with a deadline, an answer that comes later
  // is not waited for (and so not used).
  async function askWorker(message, deadline = Infinity) {
    let timer = 0;
    try {
      const answer = Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => null);
      if (deadline === Infinity) return await answer;
      const late = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
      });
      return await Promise.race([answer, late]);
    } catch (_error) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function utf8Length(text) {
    try {
      return new TextEncoder().encode(String(text)).length;
    } catch (_error) {
      return String(text).length * 3;
    }
  }

  // The interactive versions of the export's visuals: each visual's code, read
  // from the site's own conversation data (Claude, ChatGPT) or from its code
  // editor (Gemini), as a document src/html-export.js runs in a sandboxed frame
  // (see src/visual-replay.js). Best effort, and bounded in time: a visual
  // without one keeps its picture, and the export says how many have none.
  async function gatherReplays({ core, conversation, siteId, pictures, embed, sameConversation, conversationId }) {
    const replayApi = window.ChatMarkdownExporterReplay;
    const result = { replays: {}, warnings: [] };
    const entries = ((conversation.htmlTokens && conversation.htmlTokens.items) || [])
      .filter((item) => item && item.type === "visual" && typeof item.key === "string" && item.key);
    // The visuals that could have an interactive version.
    const candidates = entries.filter((entry) => (
      siteId === "claude" ? /^visualize$/i.test(String(entry.kind || ""))
        : siteId === "chatgpt" ? entry.kind === "chart"
          : siteId === "gemini" ? entry.kind === "Canvas app"
            : false
    ));
    // Web page artifacts (Claude) whose page the export has: they run like the
    // visuals, from the page as published.
    const pages = ((conversation.htmlTokens && conversation.htmlTokens.items) || [])
      .filter((item) => item && item.type === "content" && item.runnable && typeof item.key === "string" && item.key && typeof item.text === "string");
    if (!replayApi || (candidates.length === 0 && pages.length === 0)) {
      return result;
    }
    // A stalled request or a slow page must not cost the user the export they
    // already scanned: whatever is not read by then is left out.
    const deadline = Date.now() + GATHER_DEADLINE_MS;
    const inTime = () => Date.now() < deadline && sameConversation();

    const documents = new Map();
    const notes = new Map();
    for (const page of pages) {
      // (The copy that runs, else, when it is too large, the page as written.)
      const doc = (page.runText && replayApi.geminiDocument(page.runText, "html")) || replayApi.geminiDocument(page.text, "html");
      if (doc) {
        documents.set(page.key, doc);
        notes.set(page.key, PAGE_NOTE);
      }
    }
    try {
      if (candidates.length === 0) {
        // Only pages to run.
      } else if (siteId === "claude") {
        const data = await readClaudeConversation(deadline, conversationId, sameConversation);
        if (!sameConversation()) return result;
        const widgets = data ? replayApi.claudeWidgets(data) : [];
        for (const [key, widget] of replayApi.matchSources(candidates, widgets)) {
          const doc = widget.code ? replayApi.claudeDocument(widget.code) : null;
          if (doc) documents.set(key, doc);
        }
      } else if (siteId === "chatgpt") {
        // Each chart from the message the page shows it in (by the message's
        // id), so a regenerated answer's chart never stands in for the one
        // pictured. Without an id, only a conversation that never branched
        // can be matched along its one branch.
        const data = await readChatGptConversation(deadline, "", conversationId, sameConversation);
        if (!sameConversation()) return result;
        if (data) {
          const byMessage = replayApi.chatGptChartsByMessage(data);
          const pairs = [];
          const groups = new Map();
          const loose = [];
          for (const entry of candidates) {
            if (!entry.messageId) {
              loose.push(entry);
            } else if (byMessage.has(entry.messageId)) {
              if (!groups.has(entry.messageId)) groups.set(entry.messageId, []);
              groups.get(entry.messageId).push(entry);
            }
          }
          for (const [messageId, group] of groups) {
            pairs.push(...replayApi.matchSources(group, byMessage.get(messageId)));
          }
          if (loose.length > 0 && !replayApi.chatGptBranched(data)) {
            const rest = replayApi.chatGptCharts(data).filter((chart) => !groups.has(chart.messageId));
            pairs.push(...replayApi.matchSources(loose, rest));
          }
          for (const [key, chart] of pairs) {
            const doc = replayApi.chatGptChartDocument(chart.spec);
            if (doc) documents.set(key, doc);
          }
        }
      } else if (siteId === "gemini") {
        const canvases = await readGeminiCanvases(core, candidates, { inTime, sameConversation, deadline });
        if (!sameConversation()) return result;
        for (const [key, file] of canvases) {
          const doc = replayApi.geminiDocument(file.code, file.language);
          if (doc) documents.set(key, doc);
        }
      }
    } catch (_error) {
      // as if nothing was found: the warning below says so
    }

    let embedBudget = EMBED_BUDGET_CHARS;
    let replayBudget = REPLAY_BUDGET_CHARS;
    let cachedChars = 0;
    let notEmbedded = 0;
    let overBudgetVisuals = 0;
    let overBudgetPages = 0;
    const fetched = new Map();
    const libraryFetches = new Set();
    const fontFetches = new Set();
    const fetchResource = (url, as) => {
      const id = `${as} ${url}`;
      if (!fetched.has(id)) {
        const counts = as === "dataUrl" ? fontFetches : libraryFetches;
        if (counts.size >= (as === "dataUrl" ? MAX_FONT_FETCHES : MAX_LIBRARY_FETCHES) || !inTime()) return Promise.resolve(null);
        counts.add(id);
        fetched.set(id, askWorker({ kind: "replay-fetch", url, as }, deadline).then((response) => {
          const body = response && response.ok ? (as === "dataUrl" ? response.dataUrl : response.text) : null;
          // What is kept for reuse is bounded too.
          if (typeof body !== "string" || cachedChars + body.length > LIBRARY_CACHE_CHARS) return null;
          cachedChars += body.length;
          return { body, url: typeof response.url === "string" ? response.url : url };
        }));
      }
      return fetched.get(id);
    };
    // The poster's size, known before it is built: the document as base64 and
    // the poster's own few hundred characters.
    const posterSize = (doc) => Math.ceil(utf8Length(doc) / 3) * 4 + 2048;
    for (const [key, original] of documents) {
      if (!sameConversation()) return result;
      let doc = original;
      let embedded = false;
      let unsaved = [];
      if (embed) {
        const libraries = replayApi.libraryTags(doc).length;
        if (embedBudget > 0 && libraries > 0 && inTime()) {
          const saved = await replayApi.embedLibraries(doc, fetchResource, { maxBytes: Math.min(EMBED_DOCUMENT_CHARS, embedBudget) });
          if (!sameConversation()) return result;
          // The copy with its libraries, if it fits; else the one that loads
          // them from the web, which may.
          if (saved.embedded > 0 && posterSize(saved.html) <= replayBudget) {
            embedBudget -= saved.bytes;
            doc = saved.html;
            embedded = true;
            // Module code that imports from the web still needs it.
            unsaved = [...saved.failed, ...replayApi.remoteImports(doc)];
          } else {
            unsaved = [...replayApi.libraryTags(doc).map((tag) => tag.url), ...replayApi.remoteImports(doc)];
          }
        } else {
          unsaved = [...replayApi.libraryTags(doc).map((tag) => tag.url), ...replayApi.remoteImports(doc)];
        }
        notEmbedded += unsaved.length;
      }
      if (posterSize(doc) > replayBudget) {
        if (notes.has(key)) {
          overBudgetPages += 1;
        } else {
          overBudgetVisuals += 1;
        }
        continue;
      }
      const poster = replayApi.posterDocument(doc);
      replayBudget -= poster.length;
      // The visual's height on the page, with a little room for the replay's
      // own margins so that it does not scroll; a ChatGPT redraw also shows the
      // title and notes that the picture (the drawing only) leaves out.
      const picture = pictures[key];
      const shown = picture && picture.height > 0 ? picture.height : replayHeightOnPage(core, key);
      // Where it still loads from: its remaining library tags, and what an
      // embedded stylesheet could not save (a font, an @import).
      const hosts = new Set(replayApi.libraryHosts(doc));
      for (const url of unsaved) {
        try {
          hosts.add(new URL(url).host);
        } catch (_error) {
          // not an address on the web
        }
      }
      result.replays[key] = {
        poster,
        height: notes.has(key) ? PAGE_HEIGHT : shown > 0 ? shown + REPLAY_HEIGHT_SLACK + (siteId === "chatgpt" ? CHART_TEXT_HEIGHT : 0) : 0,
        hosts: [...hosts],
        embedded,
        note: notes.get(key) || REPLAY_NOTES[siteId] || "",
      };
    }

    const overBudget = overBudgetVisuals + overBudgetPages;
    const replayedVisuals = Object.keys(result.replays).filter((key) => !notes.has(key)).length;
    const missing = candidates.length - replayedVisuals - overBudgetVisuals;
    if (missing > 0) {
      result.warnings.push(missing === 1
        ? "1 visual has no interactive version: its code could not be read from the site or cannot run here."
        : `${missing} visuals have no interactive version: their code could not be read from the site or cannot run here.`);
    }
    if (overBudget > 0) {
      result.warnings.push(`${overBudget} interactive version${overBudget === 1 ? " was" : "s were"} left out to keep the export within Chrome's size limit.`);
    }
    if (notEmbedded > 0) {
      result.warnings.push(notEmbedded === 1
        ? "1 file the interactive versions need (a library or a font) could not be saved in the export; it loads from the web when a visual runs."
        : `${notEmbedded} files the interactive versions need (libraries or fonts) could not be saved in the export; they load from the web when a visual runs.`);
    }
    return result;
  }

  // What the cards stand for, from the site's conversation data (read-only,
  // with the page's sign-in; src/site-content.js reads it): Claude's
  // artifacts and files as the conversation wrote them, ChatGPT's generated
  // files (downloaded the way its file cards do), its map widgets' places and
  // the addresses of the sources it cites.
  // Null when the page shows nothing that needs it; { unavailable: true } when
  // the data could not be read, so the export can say so.
  async function gatherSupplements({ core, siteId, format, snapshots, sameConversation, conversationId }) {
    const siteContent = window.ChatMarkdownExporterSiteContent;
    if (!siteContent || (siteId !== "claude" && siteId !== "chatgpt")) {
      return null;
    }
    const shows = (selector) => document.querySelector(selector) ||
      (snapshots || []).some((snapshot) => snapshot && snapshot.clone && snapshot.clone.querySelector && snapshot.clone.querySelector(selector));
    const hasCards = () => {
      if (core && typeof core.hasContentCards === "function") {
        return Boolean(
          core.hasContentCards(document, siteId) ||
          (snapshots || []).some((snapshot) => snapshot && snapshot.clone && core.hasContentCards(snapshot.clone, siteId)),
        );
      }
      if (siteId === "claude") {
        return Boolean(shows("[data-testid='file-card-block'], [data-file-row-card]"));
      }
      return true;
    };
    if (!hasCards()) {
      return null;
    }
    const deadline = Date.now() + CONTENT_DEADLINE_MS;
    try {
      if (siteId === "claude") {
        sendProgress({ phase: "content" });
        const data = await readClaudeConversation(deadline, conversationId, sameConversation);
        if (!data || !sameConversation()) return { unavailable: true };
        return { claude: siteContent.claudeVersions(data) };
      }
      sendProgress({ phase: "content" });
      if (!conversationId) return { unavailable: true };
      const session = await chatGptToken(deadline);
      if (!sameConversation()) return { unavailable: true };
      const data = session ? await readChatGptConversation(deadline, session, conversationId, sameConversation) : null;
      if (!data || !sameConversation()) return { unavailable: true };
      const result = { chatgptMaps: siteContent.chatGptMaps(data), chatgptCitations: siteContent.chatGptCitations(data), chatgptFiles: [] };
      let budget = FILE_BUDGET_CHARS;
      for (const file of siteContent.chatGptSandboxFiles(data).slice(0, MAX_FILES)) {
        if (!sameConversation()) return { unavailable: true };
        const entry = { messageId: file.messageId, name: file.name, language: siteContent.fileLanguage(file.name, ""), text: null, binary: false, size: 0 };
        result.chatgptFiles.push(entry);
        if (Date.now() >= deadline) {
          entry.failed = true;
          continue;
        }
        const link = await fetchJson(
          `/backend-api/conversation/${conversationId}/interpreter/download?message_id=${encodeURIComponent(file.messageId)}&sandbox_path=${encodeURIComponent(file.path)}`,
          { headers: { Authorization: `Bearer ${session}` } },
          deadline,
        );
        if (!sameConversation()) return { unavailable: true };
        const rawAddress = link && typeof link.download_url === "string" ? link.download_url : "";
        const address = sameOriginDownloadUrl(rawAddress);
        if (!address) {
          entry.failed = true;
          continue;
        }
        const declaredType = link && typeof link.mime_type === "string" ? link.mime_type : "";
        const declaredSize = link && Number.isFinite(link.file_size_bytes) ? link.file_size_bytes : 0;
        entry.size = declaredSize;
        const textual = siteContent.isTextFile(file.name, declaredType);
        entry.binary = !textual;
        // A file that is not text has nothing to show in Markdown.
        if (!textual && format !== "html") continue;
        if (declaredSize > MAX_FILE_BYTES) {
          entry.tooLarge = declaredSize;
          continue;
        }
        // Past what is left of the budget for stored files (all files
        // together): said as such, not as a file too large. Without a declared
        // type the length is only known once the file is read.
        if (!textual && format === "html" && declaredSize > 0 && declaredType && dataUrlLength(declaredSize, declaredType) > budget) {
          entry.overBudget = true;
          continue;
        }
        const fetched = await fetchBlob(address, deadline, MAX_FILE_BYTES);
        if (!sameConversation()) return { unavailable: true };
        if (!fetched.blob) {
          if (fetched.tooLarge > 0) {
            entry.tooLarge = fetched.tooLarge;
            if (fetched.atLeast) {
              // A lower bound; a declared size it contradicts is not kept.
              entry.tooLargeAtLeast = true;
              entry.size = 0;
            } else if (!entry.size) {
              entry.size = fetched.tooLarge;
            }
          } else {
            entry.failed = true;
          }
          continue;
        }
        const blob = fetched.blob;
        entry.size = blob.size;
        entry.language = siteContent.fileLanguage(file.name, declaredType || blob.type);
        if (textual) {
          let text;
          try {
            text = await blobToText(blob);
          } catch (_error) {
            entry.failed = true;
            continue;
          }
          if (!sameConversation()) return { unavailable: true };
          // A file named like text that holds binary data is not shown.
          if (!/\u0000/.test(text)) {
            entry.text = text;
            continue;
          }
          entry.binary = true;
        }
        if (format === "html") {
          if (dataUrlLength(blob.size, declaredType || blob.type) > budget) {
            entry.overBudget = true;
          } else {
            const dataUrl = await blobToDataUrl(blob, declaredType || blob.type);
            if (!sameConversation()) return { unavailable: true };
            if (dataUrl && dataUrl.length <= budget) {
              entry.dataUrl = dataUrl;
              budget -= dataUrl.length;
            } else if (dataUrl) {
              entry.overBudget = true;
            } else {
              entry.failed = true;
            }
          }
        }
      }
      return result;
    } catch (_error) {
      return { unavailable: true };
    }
  }

  // The length of a blob as a data: URL (base64), as blobToDataUrl writes it.
  function dataUrlLength(bytes, type) {
    const normalized = normalizeMimeType(type);
    const safeType = /^[\w.+-]+\/[\w.+-]+$/.test(normalized) ? normalized : "application/octet-stream";
    return `data:${safeType};base64,`.length + 4 * Math.ceil(Math.max(0, Number(bytes) || 0) / 3);
  }

  function normalizeMimeType(type) {
    return String(type || "").split(";")[0].trim().toLowerCase();
  }

  // Resolves a site download link against the current page and keeps only
  // same-origin links (on https when the page itself is https).
  function sameOriginDownloadUrl(address) {
    if (typeof address !== "string" || !address.trim()) return "";
    let parsed;
    try {
      parsed = new URL(address, location.href);
    } catch (_error) {
      return "";
    }
    if (parsed.origin !== location.origin) return "";
    if (location.protocol === "https:" && parsed.protocol !== "https:") return "";
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return parsed.href;
  }

  // Reads a response body up to maxBytes, checking content-length first and
  // cancelling the stream as soon as the limit is exceeded.
  async function readBoundedBlob(response, maxBytes) {
    const headers = response && response.headers && typeof response.headers.get === "function" ? response.headers : null;
    const headerLength = headers ? headers.get("content-length") : null;
    if (headerLength !== null && headerLength !== "") {
      const declared = Number(headerLength);
      if (Number.isFinite(declared) && declared > maxBytes) {
        if (response.body && typeof response.body.cancel === "function") {
          try {
            await response.body.cancel();
          } catch (_error) {
            // Ignore stream cancellation errors.
          }
        }
        return { blob: null, tooLarge: declared };
      }
    }
    const contentType = headers ? headers.get("content-type") || "" : "";
    if (response && response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const step = await reader.read();
          if (!step || step.done) break;
          const value = step.value;
          if (!value) continue;
          let bytes = null;
          if (ArrayBuffer.isView(value)) {
            bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
          } else if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
            bytes = new Uint8Array(value);
          }
          if (!bytes) continue;
          total += bytes.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch (_error) {
              // Ignore stream cancellation errors.
            }
            // Only a lower bound: the rest was never read.
            return { blob: null, tooLarge: maxBytes, atLeast: true };
          }
          chunks.push(bytes);
        }
      } finally {
        if (typeof reader.releaseLock === "function") {
          try {
            reader.releaseLock();
          } catch (_error) {
            // Ignore lock release errors.
          }
        }
      }
      return { blob: new Blob(chunks, contentType ? { type: contentType } : undefined), tooLarge: 0 };
    }
    const blob = await response.blob();
    if (blob.size > maxBytes) {
      return { blob: null, tooLarge: blob.size };
    }
    return { blob, tooLarge: 0 };
  }

  // A same-origin download, given up after a while and above a size.
  async function fetchBlob(address, deadline, maxBytes) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const wait = Math.max(0, Math.min(FETCH_TIMEOUT_MS * 2, deadline - Date.now()));
    const timer = setTimeout(() => controller && controller.abort(), wait);
    try {
      const response = await fetch(address, { credentials: "same-origin", ...(controller ? { signal: controller.signal } : {}) });
      if (!response.ok) return { blob: null, tooLarge: 0 };
      return await readBoundedBlob(response, maxBytes);
    } catch (_error) {
      return { blob: null, tooLarge: 0 };
    } finally {
      clearTimeout(timer);
    }
  }

  function blobToText(blob) {
    if (typeof blob.text === "function") {
      return blob.text();
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
      reader.onerror = () => reject(reader.error || new Error("Could not read blob as text."));
      reader.readAsText(blob);
    });
  }

  function blobToDataUrl(blob, type) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const value = typeof reader.result === "string" ? reader.result : "";
        // FileReader names the blob's own type; a missing one becomes the
        // declared type, else a generic one.
        const normalized = normalizeMimeType(type);
        const safeType = /^[\w.+-]+\/[\w.+-]+$/.test(normalized) ? normalized : "application/octet-stream";
        resolve(value.replace(/^data:[^,]*(;base64,)/i, `data:${safeType}$1`));
      };
      reader.onerror = () => resolve("");
      reader.readAsDataURL(blob);
    });
  }

  // The images of an HTML export, by their address in the page, as data:
  // addresses (CSS pixels when pictured). The image itself when the page lets
  // it be read (its own images, blob: images, servers that allow it); else
  // the image as the page draws it (a canvas copy, when that is allowed);
  // else a picture of it from a screenshot of the tab, when it shows whole and
  // large enough. Anything else keeps its web address.
  async function gatherImages(core, addresses, sameConversation) {
    const images = {};
    const warnings = [];
    const deadline = Date.now() + IMAGE_DEADLINE_MS;
    let budget = IMAGE_BUDGET_CHARS;
    let pictured = 0;
    const pictureBudget = { charges: new Map(), overflow: new Set() };
    for (const address of addresses.slice(0, MAX_IMAGES)) {
      if (Date.now() >= deadline || !sameConversation()) break;
      if (typeof address !== "string" || /^data:/i.test(address) || !/^(?:https?:|blob:)/i.test(address)) continue;
      let entry = null;
      const blob = await fetchImage(address, deadline);
      if (!sameConversation()) break;
      const mimeType = blob ? normalizeMimeType(blob.type) : "";
      if (blob && /^image\/[\w.+-]+$/.test(mimeType) && dataUrlLength(blob.size, mimeType) <= budget) {
        const dataUrl = await blobToDataUrl(blob, mimeType);
        if (!sameConversation()) break;
        if (dataUrl) entry = { dataUrl };
      }
      if (!sameConversation()) break;
      const element = entry ? null : liveImage(address);
      if (!entry && element) {
        const copy = canvasCopy(element, budget);
        if (copy) entry = { dataUrl: copy };
      }
      if (!entry && element && pictured < MAX_PICTURED_IMAGES && Date.now() < deadline && sameConversation()) {
        const rect = element.getBoundingClientRect();
        if (rect.width >= MIN_PICTURED_IMAGE && rect.height >= MIN_PICTURED_IMAGE) {
          pictured += 1;
          const picture = await pictureVisual(core, element, address, pictureBudget, sameConversation);
          if (!sameConversation()) break;
          const after = element.getBoundingClientRect();
          // Only a picture of the whole image (not a part a carousel shows).
          if (picture && picture.width >= after.width * 0.95 - 1 && picture.height >= after.height * 0.95 - 1 &&
            picture.dataUrl.length <= budget) {
            entry = { dataUrl: picture.dataUrl, width: picture.width, height: picture.height };
          }
        }
      }
      if (entry && entry.dataUrl.length <= budget) {
        images[address] = entry;
        budget -= entry.dataUrl.length;
      }
    }
    if (sameConversation()) {
      const requestedBlobs = [...new Set((addresses || []).filter((address) => typeof address === "string" && /^blob:/i.test(address)))];
      const missing = requestedBlobs.filter((address) => !images[address]).length;
      if (missing > 0) {
        warnings.push(missing === 1
          ? "1 image that only existed in the open page (an upload or a generated image) could not be saved in the file; it is shown by its description."
          : `${missing} images that only existed in the open page (uploads or generated images) could not be saved in the file; they are shown by their descriptions.`);
      }
    }
    return { images, warnings };
  }

  async function fetchImage(address, deadline) {
    let sameOrigin = /^blob:/i.test(address);
    try {
      sameOrigin = sameOrigin || new URL(address, location.href).origin === location.origin;
    } catch (_error) {
      return null;
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const wait = Math.max(0, Math.min(FETCH_TIMEOUT_MS, deadline - Date.now()));
    const timer = setTimeout(() => controller && controller.abort(), wait);
    try {
      const response = await fetch(address, {
        // The site's own images with its sign-in; other servers only when they
        // allow it, and without the site's cookies.
        ...(sameOrigin ? { credentials: "same-origin" } : { mode: "cors", credentials: "omit" }),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!response.ok) return null;
      const { blob } = await readBoundedBlob(response, MAX_IMAGE_BYTES);
      return blob && blob.size > 0 ? blob : null;
    } catch (_error) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // The page's <img> showing this address (loaded), if it is still there; one
  // on screen before a copy the page keeps hidden (ChatGPT's previous chat).
  function liveImage(address) {
    let hidden = null;
    for (const image of document.images) {
      if ((image.currentSrc === address || image.getAttribute("src") === address || image.src === address) &&
        image.complete && image.naturalWidth > 0) {
        if (!image.closest("[data-app-shell-active-page='false']")) return image;
        hidden = hidden || image;
      }
    }
    return hidden;
  }

  // A loaded image drawn on a canvas, when the browser lets the page read it
  // back (its own and blob: images; not another server's without CORS).
  function canvasCopy(image, budget) {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d");
      if (!context) return "";
      context.drawImage(image, 0, 0);
      let dataUrl = canvas.toDataURL("image/png");
      // A large photograph is far smaller as a JPEG.
      if (dataUrl.length > 1024 * 1024) {
        const jpeg = canvas.toDataURL("image/jpeg", 0.92);
        if (jpeg.length < dataUrl.length) dataUrl = jpeg;
      }
      return dataUrl.length <= budget && /^data:image\//.test(dataUrl) ? dataUrl : "";
    } catch (_error) {
      return "";
    }
  }

  // The visual's frame height on the page now, for one that was not pictured.
  function replayHeightOnPage(core, key) {
    const attribute = core.visualKeyAttribute || "data-chat-exporter-visual";
    const element = document.querySelector(`[${attribute}="${cssEscape(key)}"]`);
    const frame = element && (element.localName === "iframe" ? element : element.querySelector("iframe"));
    const height = frame ? frame.getBoundingClientRect().height : 0;
    return height > 0 ? Math.round(height) : 0;
  }

  function cssEscape(value) {
    return typeof CSS !== "undefined" && CSS && typeof CSS.escape === "function"
      ? CSS.escape(value)
      : String(value).replace(/["\\]/g, "\\$&");
  }

  // The site's own API, with the page's sign-in; given up after a while, and in
  // any case at the gathering's deadline.
  async function fetchJson(path, init = {}, deadline = Infinity) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const wait = Math.max(0, Math.min(FETCH_TIMEOUT_MS, deadline - Date.now()));
    const timer = setTimeout(() => controller && controller.abort(), wait);
    try {
      // The site's own API only: a path on another origin is not requested,
      // and a redirect to one fails ("same-origin" mode) instead of carrying
      // the request and its cookies there.
      const url = new URL(path, location.origin);
      if (url.origin !== location.origin) {
        return null;
      }
      const response = await fetch(url.pathname + url.search, {
        ...init,
        mode: "same-origin",
        credentials: "same-origin",
        ...(controller ? { signal: controller.signal } : {}),
      });
      return response.ok ? await response.json() : null;
    } catch (_error) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

  function conversationIdFromPath(siteId, pathname) {
    const path = String(pathname || "");
    if (siteId === "claude") {
      return (new RegExp(`/chat/(${UUID})`, "i").exec(path) || [])[1] || "";
    }
    if (siteId === "chatgpt") {
      return (new RegExp(`/c/(${UUID})`, "i").exec(path) || [])[1] || "";
    }
    return "";
  }

  // Claude's page loads the conversation from its own API with the page's
  // sign-in; a conversation belongs to one of the account's organizations, and
  // the others answer 403.
  async function readClaudeConversation(deadline, id, sameConversation) {
    if (!id || (sameConversation && !sameConversation())) return null;
    const organizations = await fetchJson("/api/organizations", {}, deadline);
    if (sameConversation && !sameConversation()) return null;
    const ids = (Array.isArray(organizations) ? organizations : [])
      .map((organization) => organization && organization.uuid)
      .filter((uuid) => typeof uuid === "string" && new RegExp(`^${UUID}$`, "i").test(uuid));
    for (const organization of ids) {
      if (Date.now() >= deadline || (sameConversation && !sameConversation())) break;
      const data = await fetchJson(`/api/organizations/${organization}/chat_conversations/${id}?tree=True&rendering_mode=messages&render_all_tools=true`, {}, deadline);
      if (sameConversation && !sameConversation()) return null;
      if (data && Array.isArray(data.chat_messages)) {
        return data;
      }
    }
    return null;
  }

  // ChatGPT's page loads the conversation with the session's access token,
  // which stays in this function.
  async function readChatGptConversation(deadline, knownToken, id, sameConversation) {
    if (!id || (sameConversation && !sameConversation())) return null;
    const token = knownToken || await chatGptToken(deadline);
    if (!token || (sameConversation && !sameConversation())) return null;
    const data = await fetchJson(`/backend-api/conversation/${id}`, { headers: { Authorization: `Bearer ${token}` } }, deadline);
    if (sameConversation && !sameConversation()) return null;
    return data && data.mapping ? data : null;
  }

  async function chatGptToken(deadline) {
    const session = await fetchJson("/api/auth/session", {}, deadline);
    return session && typeof session.accessToken === "string" ? session.accessToken : "";
  }

  // A Gemini Canvas app's file is in its code editor, which opens with the
  // chip's Code toggle (value "code", else the first of its two; the labels are
  // localized). The chip must be the visual's (its title, in this
  // conversation) before the toggle, in the page when the editor is read, and
  // again when the file comes back; the read retries while the editor fills.
  // Then the chip goes back to the view it showed and the reader's place is
  // kept, also after the deadline, but not once another conversation is open.
  // A chip whose current view is unknown is left alone.
  async function readGeminiCanvases(core, entries, { inTime, sameConversation, deadline }) {
    const attribute = core.visualKeyAttribute || "data-chat-exporter-visual";
    const replayApi = window.ChatMarkdownExporterReplay;
    const files = new Map();
    const shows = (toggle) => toggle.classList.contains("mat-button-toggle-checked") ||
      Boolean(toggle.querySelector("[aria-checked='true'], [aria-pressed='true']"));
    for (const entry of entries) {
      if (!inTime()) break;
      const chip = document.querySelector(`[${attribute}="${cssEscape(entry.key)}"]`);
      if (!chip || chip.localName !== "immersive-entry-chip") continue;
      const ours = () => chip.isConnected && sameConversation() &&
        replayApi.titleKey(geminiChipTitle(chip)) === replayApi.titleKey(entry.title);
      if (!ours()) continue;
      const toggles = Array.from(chip.querySelectorAll("mat-button-toggle"));
      if (toggles.length !== 2) continue;
      const codeToggle = toggles.find((toggle) => toggle.getAttribute("value") === "code") || toggles[0];
      const shown = toggles.find(shows) || null;
      if (!shown) continue;
      const here = () => inTime() && ours();
      const restoreScroll = saveScrollOffsets(chip);
      try {
        if (shown !== codeToggle) {
          pressToggle(codeToggle);
          await waitUntil(() => !here() || chip.querySelector(".monaco-editor"), CODE_VIEW_WAIT_MS);
        }
        const until = Math.min(deadline, Date.now() + EDITOR_FILL_WAIT_MS);
        while (here()) {
          const response = await askWorker({ kind: "read-canvas-code", key: entry.key, title: entry.title }, deadline);
          if (response && response.ok && typeof response.code === "string" && response.code.trim() && here()) {
            files.set(entry.key, { code: response.code, language: typeof response.language === "string" ? response.language : "" });
            break;
          }
          if (Date.now() >= until) break;
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      } finally {
        if (shown !== codeToggle && chip.isConnected && sameConversation()) {
          pressToggle(shown);
          await waitUntil(() => !chip.isConnected || shows(shown), 3000);
        }
        if (sameConversation()) restoreScroll();
      }
    }
    return files;
  }

  // The chip's title as the export read it (exporter-core's describeGeminiCanvas):
  // its title element, else its frame's title.
  function geminiChipTitle(chip) {
    const title = chip.querySelector(".title") || chip.querySelector("[data-test-id*='title']");
    const frame = chip.querySelector("iframe");
    return (title && title.textContent) || (frame && frame.getAttribute("title")) || "";
  }

  function pressToggle(toggle) {
    const button = toggle.querySelector("button") || toggle;
    button.click();
  }

  async function waitUntil(condition, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (condition()) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return Boolean(condition());
  }

  // Brings a visual into view, waits for it to draw, and has the worker take a
  // screenshot of the tab cropped to the part of it the page shows. A visual
  // taller than the window is pictured from its top. Resolves to the picture
  // ({ dataUrl, width, height }) or null.
  async function pictureVisual(core, element, key, budget, sameConversation) {
    if (sameConversation && !sameConversation()) {
      return null;
    }
    const target = core.visualPictureElement(element);
    if (!target || typeof target.getBoundingClientRect !== "function") {
      return null;
    }
    let othersCharged = 0;
    for (const [charged, size] of budget.charges) {
      if (charged !== key) othersCharged += size;
    }
    if (othersCharged >= PICTURE_BUDGET_CHARS) {
      budget.overflow.add(key);
      return null;
    }
    // Pinch-zoomed, the screenshot shows a part of the page the element's box
    // does not describe; a tab out of view cannot be pictured at all (the
    // worker would refuse after the wait).
    if ((window.visualViewport && Math.abs((window.visualViewport.scale || 1) - 1) > 0.01) || document.hidden) {
      return null;
    }
    // A window resized or zoomed while the picture is taken makes the measured
    // box describe other pixels.
    const viewState = () => [window.innerWidth, window.innerHeight, window.devicePixelRatio || 1,
      window.visualViewport ? window.visualViewport.scale || 1 : 1].join(" ");
    // scrollIntoView scrolls every scrollable ancestor, not only the one the
    // scan moves (live test 2026-12-02: ChatGPT was left showing the visual
    // instead of the reader's place), so all of them are put back afterwards.
    const restoreScroll = saveScrollOffsets(target);
    try {
      const tall = target.getBoundingClientRect().height > window.innerHeight * 0.8;
      // A tall visual's top is placed a header's height down, so a sticky
      // header does not cover it; a smaller one is centered.
      const place = (start) => {
        const margin = target.style ? target.style.scrollMarginTop : "";
        if (start && target.style) target.style.scrollMarginTop = "72px";
        target.scrollIntoView({ block: start ? "start" : "center", inline: "nearest", behavior: "instant" });
        if (start && target.style) target.style.scrollMarginTop = margin;
      };
      place(tall);
      // A frame (a Claude or Gemini app) draws its content after it comes into
      // view; a drawing in the page itself is ready sooner.
      const framed = target.localName === "iframe" || Boolean(target.querySelector && target.querySelector("iframe"));
      await new Promise((resolve) => setTimeout(resolve, framed ? 1500 : 400));
      if (sameConversation && !sameConversation()) {
        return null;
      }
      let before = target.getBoundingClientRect();
      let box = visibleBox(element, target, before);
      // Centered, a floating control near the bottom (a scroll-down button,
      // the composer on a short window) can cover part of a visual that would
      // fit whole a little higher: try once from the top, keep the larger.
      if (!tall && (!box || box.height < Math.min(window.innerHeight, before.height) - 2)) {
        place(true);
        await new Promise((resolve) => setTimeout(resolve, 200));
        if (sameConversation && !sameConversation()) {
          return null;
        }
        const higher = target.getBoundingClientRect();
        const higherBox = visibleBox(element, target, higher);
        if (higherBox && (!box || higherBox.height > box.height)) {
          before = higher;
          box = higherBox;
        } else if (box) {
          place(false);
          await new Promise((resolve) => setTimeout(resolve, 200));
          if (sameConversation && !sameConversation()) {
            return null;
          }
          before = target.getBoundingClientRect();
          box = visibleBox(element, target, before);
        }
      }
      const view = viewState();
      if (!box || (sameConversation && !sameConversation())) {
        return null;
      }
      let response;
      try {
        response = await chrome.runtime.sendMessage({
          kind: "capture-visual",
          rect: box,
          viewport: { width: window.innerWidth, height: window.innerHeight },
          // The worker takes the screenshot only while the tab still shows it.
          page: location.origin + location.pathname,
        });
      } catch (_error) {
        return null;
      }
      if (!response || !response.ok || typeof response.dataUrl !== "string" || (sameConversation && !sameConversation())) {
        return null;
      }
      // The screenshot shows the box measured before it only if nothing moved,
      // the window kept its size, and nothing came to cover the box meanwhile.
      const after = target.getBoundingClientRect();
      if (["left", "top", "width", "height"].some((side) => Math.abs(after[side] - before[side]) > 1) || viewState() !== view) {
        return null;
      }
      const still = visibleBox(element, target, after);
      if (!still || ["left", "top", "width", "height"].some((side) => Math.abs(still[side] - box[side]) > 1)) {
        return null;
      }
      // A picture that does not fit is left out; a smaller one later may.
      if (othersCharged + response.dataUrl.length > PICTURE_BUDGET_CHARS) {
        budget.overflow.add(key);
        return null;
      }
      budget.charges.set(key, response.dataUrl.length);
      budget.overflow.delete(key);
      return { dataUrl: response.dataUrl, width: Math.round(box.width), height: Math.round(box.height) };
    } finally {
      if (!sameConversation || sameConversation()) {
        restoreScroll();
      }
    }
  }

  // The part of the target the page actually shows: its box within the window
  // and within every ancestor that clips its content (the conversation's own
  // scroller, a card), then the tallest band of rows not covered by anything
  // else (a sticky header, the composer with a draft in it). Points are
  // sampled; whatever belongs to the visual itself (its frame, an overlay of
  // its own) counts as the visual. Null when too little is left.
  function visibleBox(element, target, rect) {
    let left = Math.max(0, rect.left);
    let top = Math.max(0, rect.top);
    let right = Math.min(window.innerWidth, rect.right);
    let bottom = Math.min(window.innerHeight, rect.bottom);
    for (let node = target.parentElement || hostOf(target); node && node !== document.documentElement; node = node.parentElement || hostOf(node)) {
      let style;
      try {
        style = window.getComputedStyle(node);
      } catch (_error) {
        continue;
      }
      const clipsX = style.overflowX && style.overflowX !== "visible";
      const clipsY = style.overflowY && style.overflowY !== "visible";
      if (!clipsX && !clipsY) {
        continue;
      }
      // The ancestor's padding box: its border and scrollbar are not content.
      const clip = node.getBoundingClientRect();
      const innerLeft = clip.left + (node.clientLeft || 0);
      const innerTop = clip.top + (node.clientTop || 0);
      if (clipsX) {
        left = Math.max(left, innerLeft);
        right = Math.min(right, node.clientWidth > 0 ? innerLeft + node.clientWidth : clip.right);
      }
      if (clipsY) {
        top = Math.max(top, innerTop);
        bottom = Math.min(bottom, node.clientHeight > 0 ? innerTop + node.clientHeight : clip.bottom);
      }
    }
    if (right - left < 40 || bottom - top < 30) {
      return null;
    }
    if (typeof document.elementFromPoint !== "function") {
      return { left, top, width: right - left, height: bottom - top };
    }
    const owns = (hit) => Boolean(hit) && (hit === element || hit === target || element.contains(hit) || target.contains(hit));
    const rowStep = Math.max(4, (bottom - top) / 120);
    // The inner columns keep away from the side edges: a rounded corner is not
    // part of the box for hit testing (live test 2026-12-02: a ChatGPT module
    // lost its top and bottom rows to its own corners). They are at most 32 px
    // apart, so a button-sized overlay is found too. The edges themselves are
    // sampled outside the corner zones.
    const width = right - left;
    const inset = Math.min(width / 4, Math.max(36, width * 0.06));
    const columns = Math.min(40, Math.max(7, Math.ceil((width - 2 * inset) / 32) + 1));
    const xs = Array.from({ length: columns }, (_, column) => left + inset + ((width - 2 * inset) * column) / (columns - 1));
    const corner = Math.min(32, (bottom - top) / 4);
    let best = null;
    let runTop = null;
    let lastClear = null;
    for (let y = top + 1; y <= bottom - 1; y += rowStep) {
      const edges = y > top + corner && y < bottom - corner ? [left + 2, right - 2] : [];
      let clear = true;
      for (const x of [...xs, ...edges]) {
        if (!owns(document.elementFromPoint(x, y))) {
          clear = false;
          break;
        }
      }
      if (clear) {
        if (runTop === null) runTop = y;
        lastClear = y;
      }
      if ((!clear || y + rowStep > bottom - 1) && runTop !== null) {
        if (!best || lastClear - runTop > best.bottom - best.top) {
          best = { top: runTop, bottom: lastClear };
        }
        runTop = null;
      }
    }
    if (!best) {
      return null;
    }
    // A band that ends where the box ends keeps the box's edge; one that ends at
    // a covering element stops at the last clear sample.
    const bandTop = best.top <= top + 1 ? top : best.top;
    const bandBottom = best.bottom + rowStep > bottom - 1 ? bottom : best.bottom;
    const height = bandBottom - bandTop;
    // Too small a sliver of the visual is not a picture of it.
    if (height < 30 || height < (bottom - top) * 0.4) {
      return null;
    }
    return { left, top: bandTop, width: right - left, height };
  }

  // The scroll offsets of the element's ancestors (across shadow roots) and of
  // the window; the returned function puts back any that changed, without a
  // smooth-scrolling animation.
  function saveScrollOffsets(element) {
    const saved = [];
    let node = element.parentElement || hostOf(element);
    while (node) {
      saved.push({ node, left: node.scrollLeft, top: node.scrollTop });
      node = node.parentElement || hostOf(node);
    }
    const windowLeft = window.scrollX;
    const windowTop = window.scrollY;
    return () => {
      for (const { node: ancestor, left, top } of saved) {
        if (ancestor.scrollLeft === left && ancestor.scrollTop === top) {
          continue;
        }
        if (typeof ancestor.scrollTo === "function") {
          ancestor.scrollTo({ left, top, behavior: "instant" });
        } else {
          ancestor.scrollLeft = left;
          ancestor.scrollTop = top;
        }
      }
      if (window.scrollX !== windowLeft || window.scrollY !== windowTop) {
        window.scrollTo({ left: windowLeft, top: windowTop, behavior: "instant" });
      }
    };
  }

  function hostOf(node) {
    const root = node && typeof node.getRootNode === "function" ? node.getRootNode() : null;
    return root && root.host ? root.host : null;
  }

  // Only for the page's "generator" line; an extension context that is gone
  // (reloaded mid-export) must not fail the export.
  function extensionVersion() {
    try {
      return chrome.runtime.getManifest().version || "";
    } catch (_error) {
      return "";
    }
  }

  async function loadOptions() {
    // Defaults and the local→sync migration live in src/options-defaults.js,
    // injected ahead of this file. If it is somehow missing, falsy values still
    // degrade gracefully: includeThinking → false, filenameTemplate → core
    // default, saveAs → true.
    const shared = window.ChatMarkdownExporterOptions;
    if (shared && typeof shared.loadOptions === "function") {
      return shared.loadOptions();
    }
    return { ...(window.ChatMarkdownExporterDefaults || {}) };
  }
})();
