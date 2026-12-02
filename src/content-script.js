(function installChatMarkdownExporterContent() {
  // Bump CONTENT_VERSION whenever the popup→content-script contract changes
  // (return value, options shape, etc.) so a stale copy left in a previously
  // opened ChatGPT/Claude tab is replaced on the next export.
  const CONTENT_VERSION = 8;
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

      const options = await loadOptions();
      const site = core.detectSite(location.href);
      const siteId = site ? site.id : "";

      // The HTML export pictures each visual (chart, diagram, app) as the page
      // shows it, by visual key; the Markdown export never scrolls to them.
      // The pictures travel inside the export, so their total is capped below
      // Chrome's message size limit (and the whole export is checked below).
      // Each key is charged for its latest picture only.
      const budget = { charges: new Map(), overflow: new Set() };
      // The export belongs to the conversation it started on: opening another
      // chat in this tab meanwhile would mix the two (Codex final review
      // 2026-12-02). No picture is taken once the address changed, and the
      // export stops below.
      const startPath = location.pathname;
      const sameConversation = () => location.pathname === startPath;
      const captureVisual = format === "html" && typeof core.visualPictureElement === "function"
        ? (element, key) => (sameConversation() ? pictureVisual(core, element, key, budget) : Promise.resolve(null))
        : undefined;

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
        captureVisual,
        // Visuals the export leaves out (a thinking panel) are not pictured.
        includeThinking: options.includeThinking,
        onProgress: (info) => {
          try {
            // The promise rejects when nobody is listening; progress is best effort.
            Promise.resolve(chrome.runtime.sendMessage({ kind: "export-progress", info })).catch(() => {});
          } catch (_error) {
            // extension context gone (e.g. reloaded mid-export)
          }
        },
      });
      if (!sameConversation()) {
        throw new Error("Another conversation was opened in this tab during the export, so nothing was saved. Export again and stay on the conversation until it finishes.");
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
      });
      let content;
      let warnings = conversation.warnings;
      if (format === "html") {
        const pictures = { ...(collected.pictures || {}) };
        const sizeWarnings = [];
        const render = () => htmlExport.serializeHtml(
          sizeWarnings.length > 0 ? { ...conversation, warnings: [...conversation.warnings, ...sizeWarnings] } : conversation,
          {
            exportedAt: exportedAt.toISOString(),
            generator: `Chat Markdown Exporter ${extensionVersion()}`.trim(),
            visualImages: pictures,
          },
        );
        let rendered = render();
        // The export travels to the worker and on to the download in single
        // messages: leave out the largest pictures until it fits.
        const tooLarge = new Set();
        for (let round = 0; round < 4; round += 1) {
          const excess = byteLength(rendered.html) - MAX_EXPORT_BYTES;
          if (excess <= 0) {
            break;
          }
          const largest = Object.keys(pictures).sort((a, b) => pictures[b].dataUrl.length - pictures[a].dataUrl.length);
          if (largest.length === 0) {
            break;
          }
          let freed = 0;
          for (const key of largest) {
            freed += pictures[key].dataUrl.length;
            tooLarge.add(key);
            delete pictures[key];
            if (freed > excess) {
              break;
            }
          }
          rendered = render();
        }
        // Said in the saved page too, so it is rendered once more with it.
        const leftOut = new Set([...budget.overflow, ...tooLarge].filter((key) => !pictures[key]));
        if (leftOut.size > 0) {
          sizeWarnings.push(
            `${leftOut.size} picture${leftOut.size === 1 ? " was" : "s were"} left out to keep the export within Chrome's size limit; ${leftOut.size === 1 ? "its visual is" : "their visuals are"} shown as labelled boxes.`,
          );
          rendered = render();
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
    },
  };

  // Brings a visual into view, waits for it to draw, and has the worker take a
  // screenshot of the tab cropped to the part of it the page shows. A visual
  // taller than the window is pictured from its top. Resolves to the picture
  // ({ dataUrl, width, height }) or null.
  async function pictureVisual(core, element, key, budget) {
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
      let before = target.getBoundingClientRect();
      let box = visibleBox(element, target, before);
      // Centered, a floating control near the bottom (a scroll-down button,
      // the composer on a short window) can cover part of a visual that would
      // fit whole a little higher: try once from the top, keep the larger.
      if (!tall && (!box || box.height < Math.min(window.innerHeight, before.height) - 2)) {
        place(true);
        await new Promise((resolve) => setTimeout(resolve, 200));
        const higher = target.getBoundingClientRect();
        const higherBox = visibleBox(element, target, higher);
        if (higherBox && (!box || higherBox.height > box.height)) {
          before = higher;
          box = higherBox;
        } else if (box) {
          place(false);
          await new Promise((resolve) => setTimeout(resolve, 200));
          before = target.getBoundingClientRect();
          box = visibleBox(element, target, before);
        }
      }
      const view = viewState();
      if (!box) {
        return null;
      }
      let response;
      try {
        response = await chrome.runtime.sendMessage({
          kind: "capture-visual",
          rect: box,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        });
      } catch (_error) {
        return null;
      }
      if (!response || !response.ok || typeof response.dataUrl !== "string") {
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
      restoreScroll();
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
