(function installChatMarkdownExporterContent() {
  // Bump CONTENT_VERSION whenever the popup→content-script contract changes
  // (return value, options shape, etc.) so a stale copy left in a previously
  // opened ChatGPT/Claude tab is replaced on the next export.
  const CONTENT_VERSION = 4;
  const existing = window.ChatMarkdownExporterContent;
  if (existing && existing.__version === CONTENT_VERSION) {
    return;
  }

  window.ChatMarkdownExporterContent = {
    __version: CONTENT_VERSION,
    async exportCurrentConversation() {
      const core = window.ChatMarkdownExporter;
      if (!core) {
        throw new Error("Exporter core was not loaded.");
      }

      const options = await loadOptions();

      // collectVirtualizedConversation restores the scroll position itself,
      // including when capture fails midway.
      const collected = await core.collectVirtualizedConversation({
        document,
        window,
        delayMs: 220,
        maxPasses: 80,
        stableSteps: 2,
        restorePosition: true,
        onProgress: (info) => {
          try {
            chrome.runtime.sendMessage({ kind: "export-progress", info });
          } catch (_error) {
            // popup may have closed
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
      });
      const markdown = core.serializeMarkdown(conversation, {
        exportedAt: exportedAt.toISOString(),
      });
      const filename = core.createFilename(
        conversation.title,
        conversation.site.id,
        exportedAt,
        options.filenameTemplate,
      );

      return {
        filename,
        markdown,
        messageCount: conversation.messages.length,
        warnings: conversation.warnings,
        stats: collected.stats,
        saveAs: options.saveAs,
      };
    },
  };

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
