(function installChatMarkdownExporterContent() {
  // Bump CONTENT_VERSION whenever the popup→content-script contract changes
  // (return value, options shape, etc.) so a stale copy left in a previously
  // opened ChatGPT/Claude tab is replaced on the next export.
  const CONTENT_VERSION = 7;
  // How long the top of the history must stay unchanged before scanning down.
  // Gemini renders only the latest turns and prepends older ones once the list
  // reaches the top; the others load everything up front but get a short grace
  // period in case that changes.
  const TOP_SETTLE_MS = { gemini: 2500 };
  const DEFAULT_TOP_SETTLE_MS = 700;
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

      const options = await loadOptions();
      const site = core.detectSite(location.href);
      const siteId = site ? site.id : "";

      // collectVirtualizedConversation restores the scroll position itself,
      // including when capture fails midway. The pass budget scales with the
      // conversation's height, so no fixed maxPasses is passed.
      const collected = await core.collectVirtualizedConversation({
        document,
        window,
        delayMs: 220,
        stableSteps: 2,
        topSettleMs: TOP_SETTLE_MS[siteId] != null ? TOP_SETTLE_MS[siteId] : DEFAULT_TOP_SETTLE_MS,
        restorePosition: true,
        onProgress: (info) => {
          try {
            // The promise rejects when nobody is listening; progress is best effort.
            Promise.resolve(chrome.runtime.sendMessage({ kind: "export-progress", info })).catch(() => {});
          } catch (_error) {
            // extension context gone (e.g. reloaded mid-export)
          }
        },
      });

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
      });
      let content;
      let warnings = conversation.warnings;
      if (format === "html") {
        const rendered = htmlExport.serializeHtml(conversation, {
          exportedAt: exportedAt.toISOString(),
          generator: `Chat Markdown Exporter ${extensionVersion()}`.trim(),
        });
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
    },
  };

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
