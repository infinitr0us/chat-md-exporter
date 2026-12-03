(function initPopup() {
  const button = document.getElementById("export-button");
  const htmlButton = document.getElementById("export-html-button");
  const buttons = [
    { element: button, format: "markdown", label: "Export Markdown" },
    { element: htmlButton, format: "html", label: "Export HTML" },
  ].filter((entry) => entry.element);
  const status = document.getElementById("status");
  const warningsPanel = document.getElementById("warnings-panel");
  const warningsCount = document.getElementById("warnings-count");
  const warningsList = document.getElementById("warnings");
  const optionsLink = document.getElementById("options-link");
  const core = window.ChatMarkdownExporter;

  if (optionsLink) {
    optionsLink.addEventListener("click", (event) => {
      event.preventDefault();
      if (chrome.runtime.openOptionsPage) {
        chrome.runtime.openOptionsPage();
      }
    });
  }

  const progressListener = (message) => {
    if (!message || message.kind !== "export-progress" || !message.info) return;
    const { snapshotCount, passes, phase, visualsPictured } = message.info;
    if (phase === "saving") {
      setStatus("Waiting for you to choose where to save the file.");
    } else if (phase === "visuals") {
      setStatus(`Taking pictures of the visuals: ${visualsPictured || 0} so far. Keep this tab in view.`);
    } else if (phase === "replays") {
      setStatus("Reading the interactive versions of the visuals.");
    } else if (phase === "content") {
      setStatus("Reading the conversation's artifacts and files.");
    } else if (phase === "images") {
      setStatus("Saving the images in the file. Keep this tab in view.");
    } else if (phase === "finalize") {
      setStatus(`Finalizing: captured ${snapshotCount} message${snapshotCount === 1 ? "" : "s"}.`);
    } else {
      setStatus(`Scanning the conversation: captured ${snapshotCount} message${snapshotCount === 1 ? "" : "s"} (pass ${passes}).`);
    }
  };
  chrome.runtime.onMessage.addListener(progressListener);

  for (const entry of buttons) {
    entry.element.addEventListener("click", () => startExport(entry));
  }

  async function startExport(entry) {
    setBusy(entry);
    setStatus("Preparing export...");
    setWarnings([]);

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id || !tab.url) {
        throw new Error("No active tab is available.");
      }

      const site = core.detectSite(tab.url);
      if (!site) {
        throw new Error("Unsupported page. Open a ChatGPT, Claude, Kimi, DeepSeek, or Gemini conversation first.");
      }

      setStatus(`Scanning ${site.label} conversation...`);

      // The background worker runs the whole export so closing the popup
      // (or the Save As dialog taking focus) cannot abort it mid-scan.
      let response;
      try {
        // The page the popup was opened on: the export stops if the tab shows
        // another conversation by the time it starts.
        let page = "";
        try {
          const address = new URL(tab.url);
          page = `${address.origin}${address.pathname}`;
        } catch (_error) {
          page = "";
        }
        response = await chrome.runtime.sendMessage({ kind: "start-export", tabId: tab.id, format: entry.format, page });
      } catch (error) {
        const text = String(error && error.message);
        // The worker stopped while the export was under way.
        if (/message (?:port|channel) closed/i.test(text)) {
          setStatus("The export may still be in Chrome's downloads. Check there for its status.");
          return;
        }
        // Nothing received the request, so no export started.
        if (/receiving end does not exist/i.test(text)) {
          setStatus("The export could not start because the extension did not respond. Try again, or reload the extension at chrome://extensions.");
          return;
        }
        throw error;
      }
      if (!response || !response.ok) {
        throw new Error(response && response.error ? response.error : "Export failed.");
      }

      setWarnings(response.warnings || []);
      if (response.outcome === "saved") {
        const sizeKb = (response.byteLength / 1024).toFixed(1);
        setStatus(`Exported ${response.messageCount} messages (${sizeKb} KB) from ${site.label}.`);
      } else if (response.outcome === "cancelled") {
        setStatus("Export cancelled: the file was not saved.");
      } else if (response.outcome === "failed") {
        setStatus(`Download failed (${response.reason || "UNKNOWN"}).`);
      } else {
        setStatus("Download started. Finish the Save As dialog to save the file.");
      }
    } catch (error) {
      setStatus(error && error.message ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  // Both buttons are disabled while one export runs; the one clicked says so.
  function setBusy(active) {
    for (const entry of buttons) {
      entry.element.disabled = Boolean(active);
      entry.element.textContent = active === entry ? "Exporting..." : entry.label;
    }
  }

  function setStatus(message) {
    status.textContent = message;
  }

  function setWarnings(warnings) {
    warningsList.textContent = "";
    warningsPanel.hidden = warnings.length === 0;
    warningsPanel.open = warnings.length > 0;
    warningsCount.textContent = warnings.length > 0 ? `(${warnings.length})` : "";
    for (const warning of warnings) {
      const item = document.createElement("li");
      item.textContent = warning;
      warningsList.appendChild(item);
    }
  }
})();
