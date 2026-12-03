// Interactive versions of inline visuals for the HTML export (step 3b).
//
// A visual the site drew from code it keeps (a Claude visual's widget code, a
// Gemini Canvas app's HTML file, a ChatGPT chart's data) can be run again in
// the exported page: src/html-export.js puts a closed "Run the interactive
// version" section under the visual's picture, holding a sandboxed frame. This
// file turns each site's data into the document that frame runs:
//
// - claudeWidgets / chatGptCharts read the sources out of the conversation data
//   the site's own page loads (src/content-script.js fetches it); Gemini's file
//   comes from its code editor (src/background.js reads it).
// - matchSources pairs sources with the export's visuals by title, in order.
// - claudeDocument / geminiDocument / chatGptChartDocument build the documents;
//   Claude's page styles are not in the data, so a stand-in written from the
//   documented design tokens comes first.
// - embedLibraries saves a document's libraries inside it (the offline option).
// - posterDocument wraps a document so that it runs only once its frame is shown.
//
// Pure functions apart from embedLibraries' fetch callback; loaded into the tab
// for HTML exports and required by the tests in Node.
(function attachVisualReplay(root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ChatMarkdownExporterReplay = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function createVisualReplay() {
  "use strict";

  // Bump whenever this file changes: the worker re-injects a tab's stale copy
  // when this differs (src/background.js).
  const REPLAY_VERSION = 4;
  // A source larger than this is not a visual (or not one worth a frame).
  const MAX_SOURCE_CHARS = 2 * 1024 * 1024;
  // A message read for chart markers (a part longer than this is not read, so
  // its charts have no source and keep their pictures).
  const MAX_MESSAGE_CHARS = 8 * 1024 * 1024;
  // The chart library Claude's visuals use, and the one ChatGPT charts are
  // redrawn with.
  const CHART_JS_URL = "https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js";
  // Claude's visuals may use Tabler's outline icon font ("ti ti-home").
  const TABLER_CSS_URL = "https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@3.31.0/dist/tabler-icons-outline.min.css";

  // Titles compare on letters and digits only: Claude's page shows the tool's
  // "compound_interest_growth" as "Compound interest growth".
  function titleKey(text) {
    return String(text == null ? "" : text).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  }

  // The messages of the branch the page shows: from the leaf up its parents,
  // then in reading order. Without a usable leaf, all messages in index order,
  // but only for a conversation that never branched (an edited prompt or a
  // regenerated answer): otherwise which revision the page shows is unknown.
  function claudeBranch(data) {
    const messages = Array.isArray(data && data.chat_messages) ? data.chat_messages.filter((message) => message && typeof message === "object") : [];
    const byId = new Map(messages.filter((message) => message.uuid).map((message) => [message.uuid, message]));
    const leaf = data && data.current_leaf_message_uuid;
    if (leaf && byId.has(leaf)) {
      const branch = [];
      const seen = new Set();
      for (let message = byId.get(leaf); message && !seen.has(message.uuid); message = byId.get(message.parent_message_uuid)) {
        seen.add(message.uuid);
        branch.push(message);
      }
      return branch.reverse();
    }
    const children = new Map();
    for (const message of messages) {
      const parent = String(message.parent_message_uuid || "");
      children.set(parent, (children.get(parent) || 0) + 1);
    }
    if ([...children.values()].some((count) => count > 1)) {
      return [];
    }
    return [...messages].sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
  }

  // Claude visuals: the "show_widget" tool calls of the shown branch, in order.
  // A call whose code cannot be used keeps its place (code null), so that it is
  // not mistaken for a later visual of the same title.
  function claudeWidgets(data) {
    const widgets = [];
    for (const message of claudeBranch(data)) {
      if (message.sender !== "assistant" || !Array.isArray(message.content)) {
        continue;
      }
      for (const block of message.content) {
        if (!block || block.type !== "tool_use" || !/(?:^|[_:])show_widget$/.test(String(block.name || ""))) {
          continue;
        }
        const input = block.input && typeof block.input === "object" ? block.input : {};
        const code = input.widget_code;
        const usable = typeof code === "string" && code.trim() !== "" && code.length <= MAX_SOURCE_CHARS;
        widgets.push({ title: String(input.title || ""), code: usable ? code : null });
      }
    }
    return widgets;
  }

  // ChatGPT charts: the genui{"chart": ...} markers of each assistant message,
  // with the message's id (the page names the message showing a chart, see
  // exporter-core's visualMessageId). chatGptCharts gives the shown branch's
  // in order; chatGptChartsByMessage every message's, by id (the page may show
  // a revision other than the API's current one).
  function chatGptMessageCharts(node) {
    const message = node && node.message;
    if (!message || !message.author || message.author.role !== "assistant") {
      return [];
    }
    const messageId = String(message.id || node.id || "");
    const parts = message.content && Array.isArray(message.content.parts) ? message.content.parts : [];
    const charts = [];
    const add = (object) => {
      const content = object && object.chart && object.chart.content;
      if (content && typeof content === "object" && !Array.isArray(content)) {
        charts.push({ title: String((content.meta && content.meta.title) || ""), spec: content, messageId });
      }
    };
    for (const part of parts) {
      if (typeof part !== "string" || part.length > MAX_MESSAGE_CHARS) {
        continue;
      }
      genuiObjects(part).forEach(add);
    }
    // Some clients get the reply rewritten (ChatGPT's component layout of
    // 2026-12 stores tags such as "<MapWidgetV2 .../>" in the text); each
    // widget's content reference keeps the marker as written.
    if (charts.length === 0) {
      const references = message.metadata && Array.isArray(message.metadata.content_references)
        ? message.metadata.content_references.filter((reference) => reference && typeof reference.matched_text === "string" &&
          reference.matched_text.length <= MAX_MESSAGE_CHARS && reference.matched_text.includes("genui"))
        : [];
      references
        .map((reference, order) => ({ reference, order }))
        .sort((a, b) => (Number.isFinite(a.reference.start_idx) && Number.isFinite(b.reference.start_idx)
          ? a.reference.start_idx - b.reference.start_idx
          : a.order - b.order))
        .forEach(({ reference }) => genuiObjects(reference.matched_text).forEach(add));
    }
    return charts;
  }

  function chatGptMapping(data) {
    return data && data.mapping && typeof data.mapping === "object" ? data.mapping : {};
  }

  function chatGptCharts(data) {
    const mapping = chatGptMapping(data);
    const own = (id) => (Object.prototype.hasOwnProperty.call(mapping, id) ? mapping[id] : null);
    const branch = [];
    const seen = new Set();
    for (let id = data && data.current_node; id && own(id) && !seen.has(id); id = own(id).parent) {
      seen.add(id);
      branch.push(own(id));
    }
    return branch.reverse().flatMap(chatGptMessageCharts);
  }

  function chatGptChartsByMessage(data) {
    const byMessage = new Map();
    for (const node of Object.values(chatGptMapping(data))) {
      const charts = chatGptMessageCharts(node);
      if (charts.length > 0) {
        byMessage.set(charts[0].messageId, charts);
      }
    }
    return byMessage;
  }

  // Whether any message has more than one answer (an edited prompt or a
  // regenerated answer): then which revision the page shows needs its id.
  function chatGptBranched(data) {
    return Object.values(chatGptMapping(data)).some((node) => node && Array.isArray(node.children) && node.children.length > 1);
  }

  // The JSON objects that follow "genui" in a message's Markdown (a marker may
  // sit between the word and its object), outside fenced code blocks and code
  // spans: a marker quoted in code (an answer explaining the format) is text,
  // not a chart the page drew. Each object is parsed from the text as written
  // and skipped whole, so backticks inside it change nothing.
  function genuiObjects(text) {
    const source = String(text || "");
    const objects = [];
    let at = 0;
    let lineStart = true;
    while (at < source.length) {
      if (lineStart) {
        const fence = /^[ ]{0,3}(`{3,}|~{3,})[^\n]*/.exec(source.slice(at, at + 400));
        if (fence && !(fence[1][0] === "`" && fence[0].slice(fence[0].indexOf(fence[1]) + fence[1].length).includes("`"))) {
          const close = new RegExp(`\\n[ ]{0,3}${fence[1][0] === "`" ? "`" : "~"}{${fence[1].length},}[ \\t]*(?=\\n|$)`, "g");
          close.lastIndex = at + fence[0].length;
          const found = close.exec(source);
          at = found ? found.index + found[0].length : source.length;
          lineStart = false;
          continue;
        }
      }
      const character = source[at];
      if (character === "`") {
        let run = 1;
        while (source[at + run] === "`") run += 1;
        // The span ends at the next run of exactly as many backticks within
        // the paragraph; without one, the backticks are text.
        const paragraphEnd = source.indexOf("\n\n", at);
        const limit = paragraphEnd < 0 ? source.length : paragraphEnd;
        const closing = new RegExp(`(?<!\`)\`{${run}}(?!\`)`, "g");
        closing.lastIndex = at + run;
        const found = closing.exec(source);
        at = found && found.index < limit ? found.index + run : at + run;
        lineStart = false;
        continue;
      }
      if (source.startsWith("genui", at)) {
        const marker = /^genui[^{}"\n]{0,3}(?=\{)/.exec(source.slice(at, at + 12));
        if (marker) {
          const start = at + marker[0].length;
          const end = jsonObjectEnd(source, start);
          if (end > 0) {
            try {
              objects.push(JSON.parse(source.slice(start, end)));
              at = end;
              lineStart = false;
              continue;
            } catch (_error) {
              // not a marker after all
            }
          }
        }
      }
      lineStart = character === "\n";
      at += 1;
    }
    return objects;
  }

  // Where the JSON object starting at `start` ends (one past its brace), or -1.
  function jsonObjectEnd(text, start) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const character = text[index];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (character === "\\") {
          escaped = true;
        } else if (character === "\"") {
          inString = false;
        }
        continue;
      }
      if (character === "\"") {
        inString = true;
      } else if (character === "{") {
        depth += 1;
      } else if (character === "}") {
        depth -= 1;
        if (depth === 0) {
          return index + 1;
        }
      }
    }
    return -1;
  }

  // Pairs the export's visuals ({ key, title }, in conversation order) with
  // sources ({ title, ... }, in conversation order) by title. A title pairs only
  // when the export and the data hold the same number of visuals with it, in
  // order; otherwise (a visual that did not render, an answer regenerated with
  // the same title) which source belongs to which picture is unknown, and that
  // title gets no interactive version rather than possibly another one's code.
  function matchSources(entries, sources) {
    const wanted = new Map();
    for (const entry of entries || []) {
      const key = titleKey(entry && entry.title);
      if (!entry || !entry.key || !key) continue;
      if (!wanted.has(key)) wanted.set(key, []);
      wanted.get(key).push(entry);
    }
    const offered = new Map();
    for (const source of sources || []) {
      const key = titleKey(source && source.title);
      if (!key) continue;
      if (!offered.has(key)) offered.set(key, []);
      offered.get(key).push(source);
    }
    const matched = new Map();
    for (const [key, group] of wanted) {
      const candidates = offered.get(key) || [];
      if (candidates.length !== group.length) continue;
      group.forEach((entry, index) => matched.set(entry.key, candidates[index]));
    }
    return matched;
  }

  // In every replay: storage that works in a sandboxed frame (it has no origin
  // of its own, so localStorage throws), kept in memory for the visit.
  const RUNTIME_SHIM = `(function () {
  function memoryStorage() {
    var data = Object.create(null);
    return {
      get length() { return Object.keys(data).length; },
      key: function (index) { var keys = Object.keys(data); return index >= 0 && index < keys.length ? keys[index] : null; },
      getItem: function (key) { key = String(key); return key in data ? data[key] : null; },
      setItem: function (key, value) { data[String(key)] = String(value); },
      removeItem: function (key) { delete data[String(key)]; },
      clear: function () { data = Object.create(null); }
    };
  }
  ["localStorage", "sessionStorage"].forEach(function (name) {
    try { void window[name].length; } catch (error) {
      try { Object.defineProperty(window, name, { value: memoryStorage(), configurable: true }); } catch (ignored) {}
    }
  });
})();`;

  // Claude's visual runtime, as its design guide describes it: sendPrompt()
  // would send a message in the chat, so here it says what it would have sent;
  // links open in a new tab; the root carries data-mode like the host's.
  const CLAUDE_SCRIPT = `(function () {
  var root = document.documentElement;
  var media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  function setMode() { root.setAttribute("data-mode", media && media.matches ? "dark" : "light"); }
  setMode();
  if (media && media.addEventListener) { media.addEventListener("change", setMode); }
  var timer = 0;
  function note(text) {
    var box = document.getElementById("replay-note");
    if (!box) {
      box = document.createElement("div");
      box.id = "replay-note";
      box.setAttribute("role", "status");
      (document.body || root).appendChild(box);
    }
    box.textContent = text;
    box.hidden = false;
    clearTimeout(timer);
    timer = setTimeout(function () { box.hidden = true; }, 6000);
  }
  window.sendPrompt = function (text) {
    note("In the chat, this would ask Claude: " + String(text == null ? "" : text));
  };
  window.openLink = function (url) {
    try { window.open(String(url), "_blank", "noopener"); } catch (error) {}
  };
  document.addEventListener("click", function (event) {
    var link = event.target && event.target.closest ? event.target.closest("a[href], a[*|href]") : null;
    var href = link ? link.getAttribute("href") || link.getAttributeNS("http://www.w3.org/1999/xlink", "href") || "" : "";
    if (/^https?:/i.test(href)) {
      event.preventDefault();
      window.openLink(href);
    }
  }, true);
})();`;

  // Stops 50, 100, 200, 400, 600, 800, 900 of the nine color ramps.
  const RAMPS = {
    purple: ["#EEEDFE", "#CECBF6", "#AFA9EC", "#7F77DD", "#534AB7", "#3C3489", "#26215C"],
    teal: ["#E1F5EE", "#9FE1CB", "#5DCAA5", "#1D9E75", "#0F6E56", "#085041", "#04342C"],
    coral: ["#FAECE7", "#F5C4B3", "#F0997B", "#D85A30", "#993C1D", "#712B13", "#4A1B0C"],
    pink: ["#FBEAF0", "#F4C0D1", "#ED93B1", "#D4537E", "#993556", "#72243E", "#4B1528"],
    gray: ["#F1EFE8", "#D3D1C7", "#B4B2A9", "#888780", "#5F5E5A", "#444441", "#2C2C2A"],
    blue: ["#E6F1FB", "#B5D4F4", "#85B7EB", "#378ADD", "#185FA5", "#0C447C", "#042C53"],
    green: ["#EAF3DE", "#C0DD97", "#97C459", "#639922", "#3B6D11", "#27500A", "#173404"],
    amber: ["#FAEEDA", "#FAC775", "#EF9F27", "#BA7517", "#854F0B", "#633806", "#412402"],
    red: ["#FCEBEB", "#F7C1C1", "#F09595", "#E24B4A", "#A32D2D", "#791F1F", "#501313"],
  };

  function rampCss() {
    const dark = (list) => list.split(",").map((selector) => `:root[data-mode="dark"] ${selector}`).join(",");
    let css = "";
    for (const [name, stops] of Object.entries(RAMPS)) {
      const c = `.c-${name}`;
      const shapes = `${c}>rect,${c}>circle,${c}>ellipse,${c}>polygon,rect${c},circle${c},ellipse${c},polygon${c}`;
      const titles = `${c}>.t,${c}>.th`;
      const subtitles = `${c}>.ts`;
      // Light: 50 fill, 600 stroke, 800 title, 600 subtitle. Dark: 800 fill,
      // 200 stroke, 100 title, 200 subtitle.
      css += `${shapes}{fill:${stops[0]};stroke:${stops[4]}}${titles}{fill:${stops[5]}}${subtitles}{fill:${stops[4]}}`;
      css += `${dark(shapes)}{fill:${stops[5]};stroke:${stops[2]}}${dark(titles)}{fill:${stops[1]}}${dark(subtitles)}{fill:${stops[2]}}`;
    }
    return css;
  }

  // A stand-in for the stylesheet Claude's page gives its visuals, from the
  // values its design guide documents (tokens, text classes, ramps, controls).
  const CLAUDE_CSS = [
    ":root{color-scheme:light dark;",
    "--font-sans:\"Anthropic Sans\",system-ui,-apple-system,\"Segoe UI\",Roboto,\"Helvetica Neue\",Arial,sans-serif;",
    "--font-voice:\"Anthropic Serif\",Georgia,\"Times New Roman\",serif;",
    "--font-mono:ui-monospace,\"SF Mono\",Menlo,Consolas,monospace;",
    "--radius:8px;--pad-sm:8px;--pad-md:12px;--pad-lg:16px;--pad-xl:24px;",
    "--gap-xs:4px;--gap-sm:8px;--gap-md:12px;--gap-lg:16px;--gap-xl:24px;--h-control:36px;",
    "--font-size-caption:12px;--font-size-footnote:13px;--font-size-body:14px;--font-size-prose:16px;",
    "--font-size-code:13px;--font-size-heading:18px;--font-size-title:22px;",
    "--surface-0:#f4f3ee;--surface-1:#ffffff;--surface-2:#ffffff;--surface-3:#ffffff;--surface-popover:#ffffff;--surface-panel:#ffffff;",
    "--text-primary:#1a1a1a;--text-secondary:#666666;--text-muted:#878787;--text-disabled:rgba(11,11,11,.3);",
    "--text-accent:#185fa5;--text-danger:#a32d2d;--text-success:#3b6d11;--text-warning:#854f0b;--text-pro:#534ab7;",
    "--bg-neutral:rgba(11,11,11,.045);--bg-accent:rgba(55,138,221,.12);--bg-accent-muted:rgba(55,138,221,.1);",
    "--bg-danger:rgba(226,75,74,.12);--bg-success:rgba(99,153,34,.14);--bg-warning:rgba(239,159,39,.2);",
    "--bg-pro:rgba(127,119,221,.12);--bg-highlight:rgba(239,159,39,.33);",
    "--border:rgba(11,11,11,.1);--border-strong:rgba(11,11,11,.2);--border-stronger:rgba(11,11,11,.4);",
    "--border-accent:rgba(55,138,221,.29);--border-danger:rgba(226,75,74,.29);--border-success:rgba(99,153,34,.29);",
    "--border-warning:rgba(239,159,39,.35);--border-pro:rgba(127,119,221,.29);",
    "--fill-primary:#191919;--fill-primary-hover:#3c3c3c;--on-primary:#ffffff;",
    "--fill-secondary:rgba(11,11,11,.05);--fill-secondary-hover:rgba(11,11,11,.074);",
    "--fill-accent:#378add;--fill-accent-hover:#185fa5;--on-accent:#ffffff;--fill-brand:#d97757;--on-brand:#ffffff;",
    "--fill-danger:#e24b4a;--on-danger:#ffffff;--fill-success:#639922;--on-success:#ffffff;",
    "--fill-warning:#fac775;--on-warning:#412402;--fill-pro:#7f77dd;--on-pro:#ffffff;",
    "--fill-field:rgba(11,11,11,.03);--fill-ghost-hover:rgba(11,11,11,.05);--fill-ghost-selected:rgba(11,11,11,.1);",
    "--fill-control:rgba(11,11,11,.08);--fill-control-hover:rgba(11,11,11,.12);--fill-disabled:rgba(11,11,11,.025);",
    "--shadow-sm:0 1px 2px rgba(0,0,0,.06);--shadow-md:0 2px 8px rgba(0,0,0,.08);--shadow-lg:0 8px 24px rgba(0,0,0,.12);",
    "--shadow-popover:0 8px 24px rgba(0,0,0,.12),0 2px 6px rgba(0,0,0,.08);",
    "--p:var(--text-primary);--s:#555555;--t:var(--text-muted);--bg2:var(--bg-neutral);--b:var(--border);--page-bg:var(--surface-1)}",
    ":root[data-mode=\"dark\"]{",
    "--surface-0:#0b0b0b;--surface-1:#191919;--surface-2:#1f1f1f;--surface-3:#1f1f1f;--surface-popover:#303030;--surface-panel:#1f1f1f;",
    "--text-primary:#efefef;--text-secondary:#9c9c9c;--text-muted:#878787;--text-disabled:rgba(255,255,255,.3);",
    "--text-accent:#85b7eb;--text-danger:#f09595;--text-success:#97c459;--text-warning:#ef9f27;--text-pro:#afa9ec;",
    "--bg-neutral:rgba(255,255,255,.06);--bg-accent:rgba(55,138,221,.2);--bg-accent-muted:rgba(55,138,221,.16);",
    "--bg-danger:rgba(226,75,74,.2);--bg-success:rgba(99,153,34,.2);--bg-warning:rgba(239,159,39,.2);--bg-pro:rgba(127,119,221,.2);",
    "--border:rgba(255,255,255,.1);--border-strong:rgba(255,255,255,.2);--border-stronger:rgba(255,255,255,.4);",
    "--fill-primary:#efefef;--fill-primary-hover:#d7d7d7;--on-primary:#191919;",
    "--fill-secondary:rgba(255,255,255,.15);--fill-secondary-hover:rgba(255,255,255,.214);",
    "--fill-field:rgba(255,255,255,.05);--fill-ghost-hover:rgba(255,255,255,.075);--fill-ghost-selected:rgba(255,255,255,.15);",
    "--fill-control:rgba(255,255,255,.12);--fill-control-hover:rgba(255,255,255,.18);--fill-disabled:rgba(255,255,255,.05);",
    "--shadow-sm:0 1px 2px rgba(0,0,0,.24);--shadow-md:0 2px 8px rgba(0,0,0,.24);--shadow-lg:0 8px 24px rgba(0,0,0,.32);",
    "--s:#b4b4b4}",
    "*,*::before,*::after{box-sizing:border-box}",
    "html,body{margin:0;background:transparent}",
    "body{padding:4px 2px 8px;font:400 16px/1.7 var(--font-sans);color:var(--text-primary)}",
    "h1,h2,h3,h4{font-weight:500;color:var(--text-primary);line-height:1.3;margin:0 0 .5em}",
    "h1{font-size:22px}h2{font-size:18px}h3{font-size:16px}",
    "a{color:var(--text-accent)}code,pre{font-family:var(--font-mono);font-size:13px}",
    "svg{max-width:100%}",
    ".sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}",
    "input:not([type]),input[type=text],input[type=number],input[type=email],input[type=search],input[type=url],",
    "input[type=password],input[type=date],input[type=time],select,textarea{height:var(--h-control);padding:0 10px;",
    "border:.5px solid var(--border-strong);border-radius:var(--radius);background:var(--surface-2);color:var(--text-primary);",
    "font:inherit;font-size:14px}",
    "textarea{height:auto;min-height:72px;padding:8px 10px}",
    "input:hover,select:hover,textarea:hover{border-color:var(--border-stronger)}",
    "input:focus,select:focus,textarea:focus{outline:none;border-color:var(--fill-accent);box-shadow:0 0 0 2px var(--bg-accent)}",
    "button{padding:6px 14px;border:.5px solid var(--border-strong);border-radius:var(--radius);background:transparent;",
    "color:var(--text-primary);font:inherit;font-size:14px;line-height:1.4;cursor:pointer}",
    "button:hover{background:var(--fill-ghost-hover)}button:active{transform:scale(.98)}",
    // A full-width slider's default side margins would widen the page.
    "input[type=range]{width:100%;margin:6px 0;accent-color:var(--fill-accent)}",
    "input[type=checkbox],input[type=radio]{accent-color:var(--fill-accent)}",
    ".t,.ts,.th{font-family:var(--font-sans)}",
    ".t{font-size:14px;font-weight:400;fill:var(--text-primary);color:var(--text-primary)}",
    ".ts{font-size:12px;font-weight:400;fill:var(--text-secondary);color:var(--text-secondary)}",
    ".th{font-size:14px;font-weight:500;fill:var(--text-primary);color:var(--text-primary)}",
    ".box{fill:var(--surface-1);stroke:var(--border-strong)}",
    ".node{cursor:pointer}.node:hover{opacity:.82}",
    ".arr{fill:none;stroke:var(--text-secondary);stroke-width:1.5}",
    ".leader{fill:none;stroke:var(--text-muted);stroke-width:.5;stroke-dasharray:3 3}",
    "#replay-note{position:fixed;left:8px;right:8px;bottom:8px;z-index:2147483647;padding:8px 12px;border-radius:8px;",
    "background:var(--surface-popover);color:var(--text-primary);border:.5px solid var(--border-strong);",
    "box-shadow:var(--shadow-popover);font:13px/1.4 var(--font-sans)}",
    "#replay-note[hidden]{display:none}",
  ].join("") + rampCss();

  function claudeDocument(code) {
    const text = String(code == null ? "" : code);
    if (!text.trim() || text.length > MAX_SOURCE_CHARS) {
      return null;
    }
    // The icon font only when the code names an icon.
    const icons = /\bti-[a-z0-9]/i.test(text) ? `<link rel="stylesheet" href="${TABLER_CSS_URL}">\n` : "";
    return "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n" +
      "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n" +
      "<meta name=\"color-scheme\" content=\"light dark\">\n" +
      `<style>${CLAUDE_CSS}</style>\n${icons}<script>\n${RUNTIME_SHIM}\n${CLAUDE_SCRIPT}\n</script>\n` +
      `</head>\n<body>\n${text}\n</body>\n</html>\n`;
  }

  // A Gemini Canvas app is a whole HTML file: it runs as written, with the
  // storage stand-in first. Canvas also writes React apps, whose source is not
  // a page: only HTML (by the editor's language, or without one, a file that
  // starts like an HTML document) is replayed.
  function geminiDocument(code, language) {
    const text = String(code == null ? "" : code);
    if (!text.trim() || text.length > MAX_SOURCE_CHARS) {
      return null;
    }
    const lang = String(language || "").toLowerCase();
    if (lang ? lang !== "html" : !/^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html|html|head|body)\b/i.test(text)) {
      return null;
    }
    const shim = `<script>\n${RUNTIME_SHIM}\n</script>`;
    // Right after the real <head> (or <html>) start tag, not one in a comment.
    const tags = startTags(text);
    const anchor = tags.find((tag) => tag.name === "head") || tags.find((tag) => tag.name === "html");
    if (anchor) {
      return text.slice(0, anchor.end) + shim + text.slice(anchor.end);
    }
    return `<!doctype html>\n<meta charset="utf-8">\n${shim}\n${text}`;
  }

  // A ChatGPT chart, redrawn with Chart.js from the data the reply carries.
  // Line, bar and area charts; others (and malformed data) get no replay.
  const CHART_TYPES = new Set(["line", "bar", "area"]);
  const CHART_SCRIPT = `(function () {
  var spec = window.CHART_SPEC;
  var meta = spec.meta || {};
  function text(id, value) {
    var element = document.getElementById(id);
    if (value) { element.textContent = String(value); } else { element.parentNode.removeChild(element); }
  }
  text("chart-title", meta.title);
  text("chart-description", meta.description);
  text("chart-footer", meta.footer);
  if (typeof Chart !== "function") {
    document.getElementById("chart-plot").textContent = "The chart library could not be loaded (it comes from cdnjs.cloudflare.com).";
    return;
  }
  var dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  var ink = dark ? "#e6e6e6" : "#1f1f1f";
  var muted = dark ? "#a0a0a0" : "#5f5f5f";
  var grid = dark ? "#333333" : "#e6e6e6";
  var colors = ["#2f6fdb", "#e0732b", "#2e9e6a", "#8a5cd6", "#d1497a", "#1d9bb2", "#b8902a", "#6b7280"];
  var series = spec.series.filter(function (item) { return item && typeof item.dataKey === "string"; });
  // Numbers in the chart's own language: English-style for a chart written in
  // Latin script (not "$8万" beside English labels), else the reader's.
  var words = [meta.title, meta.description, meta.footer, spec.xAxisLabel].concat(series.map(function (item) { return item.label; })).join(" ");
  var letters = words.match(/\\p{L}/gu) || [];
  var latin = words.match(/\\p{Script=Latin}/gu) || [];
  var locale = letters.length > 0 && latin.length === letters.length ? "en-US" : undefined;
  function formatter(item) {
    var compact = item && item.valueFormat === "compact";
    var number;
    try {
      number = new Intl.NumberFormat(locale, compact ? { notation: "compact", maximumFractionDigits: 1 } : { maximumFractionDigits: 2 });
    } catch (error) {
      number = { format: function (value) { return String(value); } };
    }
    var prefix = item && item.valuePrefix ? String(item.valuePrefix) : "";
    var suffix = item && item.valueSuffix ? String(item.valueSuffix) : "";
    return function (value) {
      if (typeof value !== "number" || !isFinite(value)) { return ""; }
      return (value < 0 ? "-" : "") + prefix + number.format(Math.abs(value)) + suffix;
    };
  }
  var formats = series.map(formatter);
  var area = spec.chartType === "area";
  var rows = spec.data.filter(function (row) { return row && typeof row === "object"; });
  var datasets = series.map(function (item, index) {
    var color = colors[index % colors.length];
    return {
      label: String(item.label || item.dataKey),
      data: rows.map(function (row) { var value = row[item.dataKey]; return typeof value === "number" ? value : null; }),
      borderColor: color,
      backgroundColor: area ? color + "33" : color,
      fill: area ? "origin" : false,
      tension: 0.25,
      borderWidth: 2,
      pointRadius: rows.length > 30 ? 0 : 2,
      pointHoverRadius: 4
    };
  });
  Chart.defaults.color = muted;
  Chart.defaults.borderColor = grid;
  Chart.defaults.font.family = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
  var first = series[0] || {};
  new Chart(document.getElementById("chart-canvas"), {
    type: area ? "line" : spec.chartType,
    data: { labels: rows.map(function (row) { return row[spec.xKey] == null ? "" : String(row[spec.xKey]); }), datasets: datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: series.length > 1, labels: { color: ink, boxWidth: 12 } },
        tooltip: { callbacks: { label: function (context) { return context.dataset.label + ": " + formats[context.datasetIndex](context.parsed.y); } } }
      },
      scales: {
        x: { grid: { display: false }, title: { display: Boolean(spec.xAxisLabel), text: String(spec.xAxisLabel || "") } },
        y: {
          min: typeof spec.yAxisMin === "number" ? spec.yAxisMin : undefined,
          max: typeof spec.yAxisMax === "number" ? spec.yAxisMax : undefined,
          title: { display: Boolean(first.axisLabel), text: String(first.axisLabel || "") },
          ticks: { callback: function (value) { return formats[0] ? formats[0](value) : value; } }
        }
      }
    }
  });
})();`;

  function chatGptChartDocument(spec) {
    if (!spec || typeof spec !== "object") {
      return null;
    }
    const type = String(spec.chartType || "").toLowerCase();
    const series = Array.isArray(spec.series) ? spec.series.filter((item) => item && typeof item.dataKey === "string") : [];
    if (!CHART_TYPES.has(type) || typeof spec.xKey !== "string" || !Array.isArray(spec.data) || spec.data.length === 0 || series.length === 0) {
      return null;
    }
    const json = JSON.stringify({ ...spec, chartType: type });
    if (json.length > MAX_SOURCE_CHARS) {
      return null;
    }
    return "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n" +
      "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n" +
      "<meta name=\"color-scheme\" content=\"light dark\">\n<style>\n" +
      "html,body{height:100%;margin:0;background:transparent}\n" +
      "body{font:14px/1.5 system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif;color:CanvasText}\n" +
      ".chart{display:flex;flex-direction:column;height:100%;padding:12px 16px;box-sizing:border-box}\n" +
      "#chart-title{margin:0;font-size:16px;font-weight:600}\n" +
      "#chart-description,#chart-footer{margin:2px 0 0;font-size:13px;opacity:.75}\n" +
      "#chart-plot{position:relative;flex:1;min-height:160px;margin-top:10px}\n" +
      "</style>\n" +
      `<script src="${CHART_JS_URL}"></script>\n</head>\n<body>\n<div class="chart">\n` +
      "<h1 id=\"chart-title\"></h1>\n<p id=\"chart-description\"></p>\n" +
      "<div id=\"chart-plot\"><canvas id=\"chart-canvas\" role=\"img\"></canvas></div>\n" +
      "<p id=\"chart-footer\"></p>\n</div>\n" +
      `<script>\nwindow.CHART_SPEC = ${json.replace(/</g, "\\u003c")};\n${CHART_SCRIPT}\n</script>\n</body>\n</html>\n`;
  }

  // The start tags of a document, as HTML reads them: comments, end tags and
  // the content of elements whose text is not markup (script, style, template
  // with any nested templates, ...) are skipped, quoted attribute values may
  // hold ">", and a name is the whole element name (link-preview is not link).
  // Each token: { name, attributes (text), start, end }, plus the body of a
  // script. A tag that does not end is not a tag.
  const RAW_TEXT_ELEMENTS = new Set(["style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"]);

  function startTags(doc) {
    const html = String(doc || "");
    const tokens = [];
    let at = 0;
    while (at < html.length) {
      const open = html.indexOf("<", at);
      if (open < 0) break;
      if (html.startsWith("<!--", open)) {
        const close = html.indexOf("-->", open + 4);
        at = close < 0 ? html.length : close + 3;
        continue;
      }
      const next = html[open + 1] || "";
      if (next === "!" || next === "?" || next === "/") {
        const close = html.indexOf(">", open + 2);
        at = close < 0 ? html.length : close + 1;
        continue;
      }
      if (!/[A-Za-z]/.test(next)) {
        at = open + 1;
        continue;
      }
      const nameMatch = /^[A-Za-z][^\s/>]*/.exec(html.slice(open + 1, open + 200));
      const name = nameMatch[0].toLowerCase();
      const attributesStart = open + 1 + nameMatch[0].length;
      const gt = tagEnd(html, attributesStart);
      if (gt < 0) break;
      const token = { name, attributes: html.slice(attributesStart, gt), start: open, end: gt + 1 };
      if (name === "script" || RAW_TEXT_ELEMENTS.has(name)) {
        const close = new RegExp(`</${name}(?=[\\s/>])`, "ig");
        close.lastIndex = gt + 1;
        const found = close.exec(html);
        const closeEnd = found ? html.indexOf(">", found.index) : -1;
        if (name === "script") {
          token.body = html.slice(gt + 1, found ? found.index : html.length);
          token.end = closeEnd < 0 ? html.length : closeEnd + 1;
          tokens.push(token);
        }
        at = closeEnd < 0 ? html.length : closeEnd + 1;
        continue;
      }
      if (name === "template") {
        at = templateEnd(html, gt + 1);
        continue;
      }
      tokens.push(token);
      at = gt + 1;
    }
    return tokens;
  }

  // Where a start tag ends: the first ">" outside a quoted attribute value.
  function tagEnd(html, from) {
    let previous = "";
    for (let index = from; index < html.length; index += 1) {
      const character = html[index];
      if ((character === "\"" || character === "'") && previous === "=") {
        const close = html.indexOf(character, index + 1);
        if (close < 0) return -1;
        index = close;
        previous = character;
        continue;
      }
      if (character === ">") return index;
      if (!/\s/.test(character)) previous = character;
    }
    return -1;
  }

  // The end of a template's content, nested templates included.
  function templateEnd(html, from) {
    const pattern = /<template(?=[\s/>])|<\/template\s*>/gi;
    pattern.lastIndex = from;
    let depth = 1;
    let found;
    while ((found = pattern.exec(html))) {
      depth += found[0][1] === "/" ? -1 : 1;
      if (depth === 0) return found.index + found[0].length;
    }
    return html.length;
  }

  // A script element that loads a file may still hold documentation comments.
  const ONLY_COMMENTS = /^\s*(?:(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*$/;

  // The libraries a document loads: each <script src> (empty apart from
  // comments) and each rel=stylesheet link, with its place. (Not one already
  // in the document as a data: address.)
  function libraryTags(doc) {
    const tags = [];
    for (const token of startTags(doc)) {
      const attributes = parseAttributes(token.attributes);
      if (/^\s*data:/i.test(attributes.get("src") || attributes.get("href") || "")) continue;
      if (token.name === "script") {
        if (attributes.has("src") && ONLY_COMMENTS.test(token.body || "")) {
          tags.push({ kind: "script", start: token.start, end: token.end, url: attributes.get("src"), attributes });
        }
      } else if (token.name === "link") {
        const rel = String(attributes.get("rel") || "").toLowerCase().split(/\s+/);
        if (rel.includes("stylesheet") && attributes.has("href")) {
          tags.push({ kind: "style", start: token.start, end: token.end, url: attributes.get("href"), attributes, rel });
        }
      }
    }
    return tags;
  }
  // A tag's attributes by lower-cased name (first wins, as in HTML), values
  // with their character references decoded.
  function parseAttributes(text) {
    const attributes = new Map();
    const pattern = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let found;
    while ((found = pattern.exec(String(text || "")))) {
      const name = found[1].toLowerCase();
      if (!attributes.has(name)) {
        const value = found[2] != null ? found[2] : found[3] != null ? found[3] : found[4] != null ? found[4] : "";
        attributes.set(name, decodeEntities(value));
      }
    }
    return attributes;
  }

  function decodeEntities(value) {
    return String(value)
      .replace(/&#x([0-9a-f]+);?/gi, (match, hex) => safeCodePoint(parseInt(hex, 16), match))
      .replace(/&#(\d+);?/g, (match, decimal) => safeCodePoint(parseInt(decimal, 10), match))
      .replace(/&quot;/gi, "\"").replace(/&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&amp;/gi, "&");
  }

  function safeCodePoint(value, fallback) {
    return Number.isInteger(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : fallback;
  }

  function attributeText(name, value) {
    return value === "" ? ` ${name}` : ` ${name}="${String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`;
  }

  // The web addresses a document's own module code imports (an inline module
  // or import map, or a dynamic import() anywhere): they still load from the
  // web when the libraries are saved in the file.
  function remoteImports(doc) {
    const urls = new Set();
    // import x from "...", import "...", export ... from "..." (modules
    // only) and import("...") anywhere; other addresses in the code (an SVG
    // namespace, a link) are not libraries.
    const scan = (code, isModule) => {
      const patterns = [/\bimport\s*\(\s*["'`](https?:\/\/[^"'`\s]+)["'`]/g];
      if (isModule) {
        patterns.push(/\b(?:import|export)\b[^;"'`]*?\bfrom\s*["'](https?:\/\/[^"'\s]+)["']/g, /\bimport\s*["'](https?:\/\/[^"'\s]+)["']/g);
      }
      for (const pattern of patterns) {
        for (const found of code.matchAll(pattern)) urls.add(found[1]);
      }
    };
    for (const token of startTags(doc)) {
      if (token.name !== "script" || token.body == null) continue;
      const attributes = parseAttributes(token.attributes);
      if (attributes.has("src")) continue;
      const type = String(attributes.get("type") || "").trim().toLowerCase();
      if (type === "importmap") {
        try {
          const map = JSON.parse(token.body);
          const values = [...Object.values(map.imports || {}), ...Object.values(map.scopes || {}).flatMap((scope) => Object.values(scope || {}))];
          for (const value of values) {
            if (typeof value !== "string") continue;
            if (/^https?:\/\//i.test(value)) urls.add(value);
            // A page's own module the export linked in (src/site-content.js
            // inlinePageAssets): what it imports from the web.
            const linked = /^data:text\/javascript;base64,([A-Za-z0-9+/=]*)$/i.exec(value);
            if (linked) scan(utf8FromBase64(linked[1]), true);
          }
        } catch (_error) {
          // not a map the browser would use either
        }
        continue;
      }
      scan(token.body, type === "module");
    }
    return [...urls];
  }

  function utf8FromBase64(value) {
    try {
      const binary = atob(value);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      return new TextDecoder().decode(bytes);
    } catch (_error) {
      return "";
    }
  }

  // The hosts a document loads libraries from, for the note under the visual.
  function libraryHosts(doc) {
    const hosts = new Set();
    for (const tag of [...libraryTags(doc), ...remoteImports(doc).map((url) => ({ url }))]) {
      try {
        const url = new URL(tag.url);
        if (/^https?:$/.test(url.protocol)) hosts.add(url.host);
      } catch (_error) {
        // a relative or broken address loads nothing from the web
      }
    }
    return [...hosts];
  }

  // The offline option: each classic script and stylesheet the document loads
  // from the web is fetched through fetchResource(url, "text") (resolving to
  // { body, url } with the address it came from, or null) and saved in the
  // document. A script becomes a data: address, so its text needs no escaping;
  // a stylesheet becomes a <style> element whose fonts are fetched with
  // fetchResource(url, "dataUrl") while they fit. Left on the web: module
  // scripts (their imports would not resolve), deferred and async scripts
  // (inlined they would run too early), anything pinned by integrity, and
  // whatever does not fit maxBytes. The result names what was not saved.
  async function embedLibraries(doc, fetchResource, options = {}) {
    const maxBytes = options.maxBytes > 0 ? options.maxBytes : 8 * 1024 * 1024;
    const fontBytes = options.fontBytes > 0 ? options.fontBytes : 1536 * 1024;
    const state = { used: 0, fonts: 0, maxBytes, fontBytes, failed: [] };
    const html = String(doc || "");
    const parts = [];
    let embedded = 0;
    let at = 0;
    for (const tag of libraryTags(html)) {
      parts.push(html.slice(at, tag.start));
      at = tag.end;
      const original = html.slice(tag.start, tag.end);
      const keep = () => {
        state.failed.push(tag.url);
        parts.push(original);
      };
      const type = String(tag.attributes.get("type") || "").trim().toLowerCase();
      // A style set (alternate, titled) or a sheet a script may switch (an id,
      // disabled) would lose that role as a <style> element.
      const switchable = tag.kind === "style" &&
        (tag.rel.includes("alternate") || ["disabled", "title", "id"].some((name) => tag.attributes.has(name)));
      if (!/^https:\/\//i.test(tag.url) || tag.attributes.has("integrity") || switchable ||
        (tag.kind === "script" && (type === "module" || tag.attributes.has("defer") || tag.attributes.has("async")))) {
        keep();
        continue;
      }
      let fetched = null;
      try {
        fetched = await fetchResource(tag.url, "text");
      } catch (_error) {
        fetched = null;
      }
      if (!fetched || typeof fetched.body !== "string") {
        keep();
        continue;
      }
      if (tag.kind === "script") {
        const address = `data:text/javascript;base64,${base64Utf8(fetched.body)}`;
        if (state.used + address.length > state.maxBytes) {
          keep();
          continue;
        }
        state.used += address.length;
        const kept = [...tag.attributes].filter(([name]) => !["src", "integrity", "crossorigin", "referrerpolicy", "nonce"].includes(name));
        parts.push(`<script${kept.map(([name, value]) => attributeText(name, value)).join("")} src="${address}"></script>`);
      } else {
        if (state.used + fetched.body.length > state.maxBytes) {
          keep();
          continue;
        }
        const css = await inlineStylesheetUrls(fetched.body, fetched.url || tag.url, fetchResource, state);
        if (state.used + css.length > state.maxBytes) {
          keep();
          continue;
        }
        state.used += css.length;
        const media = tag.attributes.get("media");
        parts.push(`<style${media ? attributeText("media", media) : ""}>${String(css).replace(/<\/style/gi, "<\\/style")}</style>`);
      }
      embedded += 1;
    }
    parts.push(html.slice(at));
    return { html: parts.join(""), embedded, failed: state.failed, bytes: state.used };
  }

  // A stylesheet's own addresses made absolute (against the address it really
  // came from); its fonts saved as data: addresses while they fit (a font face
  // listing several formats keeps only its WOFF2 one). A font or @import left
  // on the web is reported as not saved; references to the page (#id) stay.
  async function inlineStylesheetUrls(css, base, fetchResource, state) {
    const text = preferWoff2(css);
    const pattern = /url\(\s*(["']?)([^"')]+)\1\s*\)/g;
    const references = [];
    let found;
    while ((found = pattern.exec(text))) {
      const raw = found[2].trim();
      const reference = { index: found.index, length: found[0].length, original: found[0], keep: /^(?:data:|#)/i.test(raw) };
      if (!reference.keep) {
        try {
          reference.absolute = new URL(raw, base).href;
        } catch (_error) {
          reference.keep = true;
        }
      }
      if (reference.absolute && /^https:/i.test(reference.absolute) && /\.(?:woff2?|ttf|otf)(?:[?#]|$)/i.test(reference.absolute)) {
        reference.font = true;
        reference.priority = fontPriority(text, found.index);
      }
      references.push(reference);
    }
    // Fonts in order of use: Google Fonts lists its Latin subsets last, and
    // they are the ones most text needs, so they come first while the budget
    // lasts. A few at a time.
    const fonts = references.filter((reference) => reference.font).sort((a, b) => a.priority - b.priority);
    let added = 0;
    for (let index = 0; index < fonts.length && state.fonts < state.fontBytes; index += FONT_BATCH) {
      const batch = fonts.slice(index, index + FONT_BATCH);
      const results = await Promise.all(batch.map((reference) => Promise.resolve()
        .then(() => fetchResource(reference.absolute, "dataUrl"))
        .catch(() => null)));
      batch.forEach((reference, position) => {
        const fetched = results[position];
        const dataUrl = fetched && typeof fetched.body === "string" && /^data:font\//i.test(fetched.body) ? fetched.body : null;
        if (dataUrl && state.fonts + dataUrl.length <= state.fontBytes &&
          state.used + added + dataUrl.length + text.length <= state.maxBytes) {
          state.fonts += dataUrl.length;
          added += dataUrl.length;
          reference.dataUrl = dataUrl;
        }
      });
    }
    const parts = [];
    let at = 0;
    for (const reference of references) {
      parts.push(text.slice(at, reference.index));
      at = reference.index + reference.length;
      if (reference.keep) {
        parts.push(reference.original);
      } else if (!/^https:/i.test(reference.absolute)) {
        parts.push("url(\"\")");
      } else if (reference.dataUrl) {
        parts.push(`url("${reference.dataUrl}")`);
      } else {
        if (reference.font) state.failed.push(reference.absolute);
        parts.push(`url("${reference.absolute.replace(/"/g, "%22")}")`);
      }
    }
    parts.push(text.slice(at));
    // An @import is a further stylesheet this one loads from the web: its
    // address made absolute (the url() form already is), and reported.
    return parts.join("").replace(/@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1(\s*\))?/gi, (match, quote, address) => {
      let absolute;
      try {
        absolute = new URL(address, base).href;
      } catch (_error) {
        state.failed.push(address);
        return match;
      }
      state.failed.push(absolute);
      return `@import url("${absolute.replace(/"/g, "%22")}")`;
    });
  }

  const FONT_BATCH = 6;

  // How much a font face matters, by the subset comment Google Fonts puts
  // before it: Latin first, then Latin Extended and unlabelled faces, then
  // the other scripts.
  function fontPriority(css, index) {
    const face = css.lastIndexOf("@font-face", index);
    const before = face < 0 ? "" : css.slice(Math.max(0, face - 80), face);
    const label = (/\/\*\s*([\w-]+)\s*\*\/\s*$/.exec(before) || [])[1];
    if (!label) return 1;
    const name = label.toLowerCase();
    return name === "latin" ? 0 : name === "latin-ext" ? 1 : 2;
  }

  function preferWoff2(css) {
    return String(css).replace(/(\bsrc\s*:\s*)([^;{}]+)/gi, (match, prefix, value) => {
      const sources = value.split(/,(?=\s*(?:url|local)\()/i);
      const woff2 = sources.find((source) => /format\(\s*["']?woff2["']?\s*\)/i.test(source));
      return woff2 && sources.length > 1 ? `${prefix}${woff2.trim()}` : match;
    });
  }

  // The frame's first document: the replay as base64 (no escaping to reason
  // about, a known size). The first time the frame is shown, it replaces itself
  // with a blob: copy of the replay. A blob document has an address of its own:
  // in a srcdoc frame, document.baseURI would be the saved file's path
  // (file:///C:/Users/..., checked in Chrome 2026-12-02), readable by the
  // visual's code. A closed section runs nothing and loads nothing; without
  // IntersectionObserver the reader starts it with a button.
  const POSTER_SCRIPT = `(function () {
  var started = false;
  var holder = document.getElementById("replay");
  function start() {
    if (started) { return; }
    started = true;
    var binary = atob(holder.getAttribute("data-source"));
    var bytes = new Uint8Array(binary.length);
    for (var index = 0; index < binary.length; index += 1) { bytes[index] = binary.charCodeAt(index); }
    location.replace(URL.createObjectURL(new Blob([bytes], { type: "text/html;charset=utf-8" })));
  }
  if (typeof IntersectionObserver !== "function") {
    holder.textContent = "";
    var button = document.createElement("button");
    button.type = "button";
    button.textContent = "Run";
    button.addEventListener("click", start);
    holder.appendChild(button);
    return;
  }
  var observer = new IntersectionObserver(function (entries) {
    for (var index = 0; index < entries.length; index += 1) {
      if (entries[index].isIntersecting) { observer.disconnect(); start(); return; }
    }
  });
  observer.observe(document.body);
})();`;

  function posterDocument(doc) {
    return "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"color-scheme\" content=\"light dark\">" +
      "<style>html,body{margin:0;background:transparent;font:14px/1.5 system-ui,sans-serif;color:GrayText}p{margin:0;padding:12px 14px}</style>" +
      `</head><body><p id="replay" data-source="${base64Utf8(doc)}">Starting the interactive version...</p>` +
      `<script>${POSTER_SCRIPT}</script></body></html>`;
  }

  function base64Utf8(text) {
    const bytes = new TextEncoder().encode(String(text));
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
    }
    return btoa(binary);
  }

  return {
    __version: REPLAY_VERSION,
    CHART_JS_URL,
    TABLER_CSS_URL,
    titleKey,
    claudeWidgets,
    chatGptCharts,
    chatGptChartsByMessage,
    chatGptBranched,
    genuiObjects,
    matchSources,
    claudeDocument,
    geminiDocument,
    chatGptChartDocument,
    libraryHosts,
    embedLibraries,
    libraryTags,
    remoteImports,
    posterDocument,
  };
});
