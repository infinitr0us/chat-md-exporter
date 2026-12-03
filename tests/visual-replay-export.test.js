// Interactive versions of visuals in the HTML export (step 3b, 2026-12): the
// replay section src/html-export.js writes, and the content script's gathering
// of each site's sources. Fixtures are the synthetic step-1 samples.
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const exporter = require("../src/exporter-core.js");
const htmlExport = require("../src/html-export.js");
const replay = require("../src/visual-replay.js");
const { DEFAULTS } = require("../src/options-defaults.js");
const { JSDOM } = require("./dom-helpers.js");
const { libraries } = require("./html-helpers.js");

const EXPORTED_AT = "2026-12-02T00:00:00.000Z";
const CONTENT_SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "content-script.js"), "utf8");
const CONVERSATION_ID = "00000000-0000-4000-8000-0000000000aa";
const PNG = "data:image/png;base64,iVBORw0KGgo=";
// The id of the message holding the ChatGPT fixture's chart.
const SHOWN = "00000000-0000-4000-8000-000000000032";

function fixture(site) {
  return fs.readFileSync(path.join(__dirname, "fixtures", `${site}-visuals-2026-12-sample.html`), "utf8");
}

// Marks the site's visuals with keys, as the collector does during the scan.
function markVisuals(document, selector) {
  const keys = [];
  document.querySelectorAll(selector).forEach((element, index) => {
    const key = `v${index + 1}-0`;
    element.setAttribute("data-chat-exporter-visual", key);
    keys.push(key);
  });
  return keys;
}

function decodePoster(poster) {
  return Buffer.from(/data-source="([A-Za-z0-9+/=]*)"/.exec(poster)[1], "base64").toString("utf8");
}

function cspOf(page) {
  return page.querySelector('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
}

test("a visual with an interactive version gets a closed, sandboxed replay section", () => {
  const url = `https://claude.ai/chat/${CONVERSATION_ID}`;
  const document = new JSDOM(fixture("claude"), { url }).window.document;
  const [app, excalidraw] = markVisuals(document, "[data-mcp-app-row]");
  const conversation = exporter.extractConversation(document, { url, target: "html" });
  const doc = replay.claudeDocument("<canvas></canvas><script>draw()</script>");
  const poster = replay.posterDocument(doc);
  const { html } = htmlExport.serializeHtml(conversation, {
    exportedAt: EXPORTED_AT,
    visualImages: { [app]: { dataUrl: PNG, width: 600, height: 300, title: "Orbit notes sync backlog", kind: "visualize" } },
    visualReplays: { [app]: { poster, height: 5000, hosts: ["cdnjs.cloudflare.com", "bad host!"], embedded: false, note: "Styled after the site." } },
    ...libraries(),
  });
  const page = new JSDOM(html).window.document;
  const box = page.querySelector(".visual-replayable");
  assert.ok(box, "the visual is a replayable block");
  assert.equal(box.localName, "div");
  assert.ok(box.querySelector("img.visual-picture"), "the picture stays");
  const details = box.querySelector("details.visual-replay");
  assert.equal(details.hasAttribute("open"), false, "closed until the reader opens it");
  assert.equal(details.querySelector("summary").textContent, "Run the interactive version");
  const frame = details.querySelector("iframe");
  assert.equal(frame.getAttribute("sandbox"), "allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads");
  assert.ok(!/allow-same-origin/.test(frame.getAttribute("sandbox")));
  assert.equal(frame.getAttribute("srcdoc"), poster, "the poster survives attribute escaping");
  assert.equal(decodePoster(frame.getAttribute("srcdoc")), doc);
  assert.equal(details.querySelector(".visual-replay-frame").getAttribute("style"), "height:1000px", "height is capped");
  const note = details.querySelector(".visual-note").textContent;
  assert.match(note, /Styled after the site\. When opened, it loads libraries from cdnjs\.cloudflare\.com\.$/);
  assert.ok(!note.includes("bad host"));
  // The page allows scripts only because its frames inherit its policy; it has none itself.
  assert.match(cspOf(page), /script-src 'unsafe-inline' 'unsafe-eval' https: data:;/);
  assert.match(cspOf(page), /frame-src blob:;/, "the poster's blob: copy of the replay (review C3)");
  // A web page artifact's linked JSON and CSS modules (data: addresses).
  assert.match(cspOf(page), /connect-src https: data:;/);
  assert.match(cspOf(page), /style-src 'unsafe-inline' https: data:;/);
  assert.match(cspOf(page), /base-uri 'none'/);
  assert.equal(page.querySelectorAll("script").length, 0);
  // The Excalidraw row has no replay and stays a plain box.
  assert.equal(page.querySelectorAll(".visual-replayable").length, 1);
  assert.ok(excalidraw);
});

test("without interactive versions the page keeps its script-free policy", () => {
  const url = `https://claude.ai/chat/${CONVERSATION_ID}`;
  const document = new JSDOM(fixture("claude"), { url }).window.document;
  const [app] = markVisuals(document, "[data-mcp-app-row]");
  const conversation = exporter.extractConversation(document, { url, target: "html" });
  for (const visualReplays of [undefined, {}, { [app]: { poster: "" } }, { [app]: { poster: 42 } }, { other: { poster: "<p>x</p>" } }]) {
    const { html } = htmlExport.serializeHtml(conversation, { exportedAt: EXPORTED_AT, visualReplays, ...libraries() });
    const page = new JSDOM(html).window.document;
    assert.equal(page.querySelectorAll("details.visual-replay, iframe").length, 0);
    assert.equal(cspOf(page), "default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'");
  }
});

test("a visual inside a sentence gets no replay section, and embedded libraries are named as saved", () => {
  const url = "https://chatgpt.com/c/inline";
  const html = `<title>T</title><main><article data-message-author-role="user"><div class="whitespace-pre-wrap">q</div></article>` +
    `<article data-message-author-role="assistant"><div class="markdown prose"><p>See <svg data-chat-exporter-visual="v1-0" role="img" aria-label="Spark"><text>A</text><text>B</text><rect></rect><rect></rect><rect></rect><rect></rect><rect></rect></svg> here.</p>` +
    `<p><svg data-chat-exporter-visual="v1-1" role="img" aria-label="Alone"><text>A</text><text>B</text><rect></rect><rect></rect><rect></rect><rect></rect><rect></rect></svg></p></div></article></main>`;
  const conversation = exporter.extractConversation(new JSDOM(html, { url }).window.document, { url, target: "html" });
  const poster = replay.posterDocument("<p>x</p>");
  const result = htmlExport.serializeHtml(conversation, {
    exportedAt: EXPORTED_AT,
    visualReplays: {
      "v1-0": { poster, height: 50, hosts: [], embedded: true },
      "v1-1": { poster, height: 50, hosts: ["cdn.tailwindcss.com"], embedded: true },
    },
    ...libraries(),
  });
  const page = new JSDOM(result.html).window.document;
  const sections = page.querySelectorAll("details.visual-replay");
  assert.equal(sections.length, 1, "only the visual that stands alone");
  assert.equal(sections[0].querySelector(".visual-replay-frame").getAttribute("style"), "height:200px", "height has a floor");
  assert.match(sections[0].querySelector(".visual-note").textContent, /saved in this file, except those from cdn\.tailwindcss\.com, which load from the web\.$/);
});

// The content script, loaded in a page of the given site with the HTML
// renderer, the replay module and a stand-in worker and network.
function loadExport(t, { site, url, html, options = {}, fetchMap = {}, worker = () => undefined, beforeCollect, afterExtract, onFetch }) {
  const dom = new JSDOM(html, { url, runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const window = dom.window;
  const fetches = [];
  const messages = [];
  window.fetch = async (input, init = {}) => {
    const address = String(input);
    fetches.push({ address, init });
    if (onFetch) onFetch(address);
    const entry = Object.prototype.hasOwnProperty.call(fetchMap, address) ? fetchMap[address] : { status: 404 };
    const status = entry.status || 200;
    return { ok: status >= 200 && status < 300, status, json: async () => entry.body };
  };
  window.ChatMarkdownExporterOptions = { loadOptions: async () => ({ ...DEFAULTS, ...options }) };
  window.chrome = {
    runtime: {
      getManifest: () => ({ version: "9.9.9" }),
      sendMessage: async (message) => {
        messages.push(message);
        return worker(message);
      },
    },
  };
  window.ChatMarkdownExporter = {
    ...exporter,
    collectVirtualizedConversation: async () => {
      if (beforeCollect) await beforeCollect(window);
      const keys = [...window.document.querySelectorAll("[data-chat-exporter-visual]")].map((element) => element.getAttribute("data-chat-exporter-visual"));
      return { snapshots: [], stats: {}, pictures: Object.fromEntries(keys.map((key) => [key, { dataUrl: PNG, width: 600, height: 420 }])) };
    },
    // The page as it is when the interactive versions are read.
    extractConversation: (document, extractionOptions) => {
      const conversation = exporter.extractConversation(document, extractionOptions);
      if (afterExtract) afterExtract(window);
      return conversation;
    },
  };
  window.ChatMarkdownExporterHtml = {
    ...htmlExport,
    serializeHtml: (conversation, serializeOptions) => htmlExport.serializeHtml(conversation, { ...libraries(), ...serializeOptions }),
  };
  window.ChatMarkdownExporterReplay = replay;
  window.eval(CONTENT_SOURCE);
  assert.ok(site);
  return { window, fetches, messages, run: () => window.ChatMarkdownExporterContent.exportCurrentConversation({ format: "html" }) };
}

const claudeData = (title, code) => ({
  current_leaf_message_uuid: "a1",
  chat_messages: [
    { uuid: "h1", parent_message_uuid: "root", sender: "human", index: 0, content: [{ type: "text", text: "draw" }] },
    { uuid: "a1", parent_message_uuid: "h1", sender: "assistant", index: 1, content: [{ type: "tool_use", name: "mcp__visualize__show_widget", input: { title, widget_code: code } }] },
  ],
});

test("a Claude export reads the widget code from the conversation data and runs it in the replay", async (t) => {
  const org1 = "00000000-0000-4000-8000-0000000000b1";
  const org2 = "00000000-0000-4000-8000-0000000000b2";
  const conversationPath = (org) => `/api/organizations/${org}/chat_conversations/${CONVERSATION_ID}?tree=True&rendering_mode=messages&render_all_tools=true`;
  const { run, fetches, messages } = loadExport(t, {
    site: "claude",
    url: `https://claude.ai/chat/${CONVERSATION_ID}`,
    html: fixture("claude"),
    fetchMap: {
      "/api/organizations": { body: [{ uuid: org1 }, { uuid: org2 }, { uuid: "not-a-uuid" }] },
      [conversationPath(org1)]: { status: 403 },
      [conversationPath(org2)]: { body: claudeData("orbit_notes_sync_backlog", '<div class="ti ti-home"></div><script>window.ran = 1</script>') },
    },
    beforeCollect: (window) => markVisuals(window.document, "[data-mcp-app-row]"),
  });
  const result = await run();
  assert.deepEqual(fetches.map((entry) => entry.address), ["/api/organizations", conversationPath(org1), conversationPath(org2)]);
  // The site's own API, with its sign-in, and never another origin (Codex review 2026-12-03).
  assert.ok(fetches.every((entry) => entry.init.credentials === "same-origin" && entry.init.mode === "same-origin"));
  assert.ok(messages.some((message) => message.kind === "export-progress" && message.info.phase === "replays"));
  assert.ok(!messages.some((message) => message.kind === "replay-fetch"), "nothing is fetched for embedding by default");
  const page = new JSDOM(result.content).window.document;
  const frames = page.querySelectorAll("details.visual-replay iframe");
  assert.equal(frames.length, 1);
  const doc = decodePoster(frames[0].getAttribute("srcdoc"));
  assert.ok(doc.includes('<body>\n<div class="ti ti-home"></div><script>window.ran = 1</script>'));
  assert.ok(doc.includes(replay.TABLER_CSS_URL));
  assert.equal(page.querySelector(".visual-replay-frame").getAttribute("style"), "height:436px", "the picture's height, with room for margins");
  assert.match(page.querySelector("details.visual-replay .visual-note").textContent, /Styled after Claude's page/);
  assert.ok(!result.warnings.some((warning) => /interactive/.test(warning)), result.warnings.join("\n"));
});

test("a Claude export whose data cannot be read says so and keeps the picture", async (t) => {
  const { run } = loadExport(t, {
    site: "claude",
    url: `https://claude.ai/chat/${CONVERSATION_ID}`,
    html: fixture("claude"),
    fetchMap: { "/api/organizations": { status: 401 } },
    beforeCollect: (window) => markVisuals(window.document, "[data-mcp-app-row]"),
  });
  const result = await run();
  const page = new JSDOM(result.content).window.document;
  assert.equal(page.querySelectorAll("details.visual-replay").length, 0);
  assert.equal(page.querySelectorAll("img.visual-picture").length, 2, "the pictures stay (this stand-in scan pictured both rows)");
  assert.match(cspOf(page), /^default-src 'none'; img-src/);
  assert.ok(result.warnings.includes("1 visual has no interactive version: its code could not be read from the site or cannot run here."), result.warnings.join("\n"));
});

test("with the option off nothing is read and nothing runs", async (t) => {
  const { run, fetches, messages } = loadExport(t, {
    site: "claude",
    url: `https://claude.ai/chat/${CONVERSATION_ID}`,
    html: fixture("claude"),
    options: { interactiveVisuals: false },
    beforeCollect: (window) => markVisuals(window.document, "[data-mcp-app-row]"),
  });
  const result = await run();
  assert.equal(fetches.length, 0);
  assert.ok(!messages.some((message) => message.info && message.info.phase === "replays"));
  assert.equal(new JSDOM(result.content).window.document.querySelectorAll("iframe").length, 0);
});

test("the offline option saves the libraries in the replay through the worker", async (t) => {
  const org = "00000000-0000-4000-8000-0000000000b2";
  const { run, messages } = loadExport(t, {
    site: "claude",
    url: `https://claude.ai/chat/${CONVERSATION_ID}`,
    html: fixture("claude"),
    options: { embedVisualLibraries: true },
    fetchMap: {
      "/api/organizations": { body: [{ uuid: org }] },
      [`/api/organizations/${org}/chat_conversations/${CONVERSATION_ID}?tree=True&rendering_mode=messages&render_all_tools=true`]: {
        body: claudeData("Orbit notes sync backlog", `<canvas></canvas><script src="${replay.CHART_JS_URL}"></script><script src="https://cdn.example/gone.js"></script>`),
      },
    },
    worker: (message) => {
      if (message.kind !== "replay-fetch") return undefined;
      return message.url === replay.CHART_JS_URL ? { ok: true, text: "window.Chart = function () {};" } : { ok: false, reason: "HTTP 404" };
    },
    beforeCollect: (window) => markVisuals(window.document, "[data-mcp-app-row]"),
  });
  const result = await run();
  assert.deepEqual(messages.filter((message) => message.kind === "replay-fetch").map((message) => [message.url, message.as]), [
    [replay.CHART_JS_URL, "text"],
    ["https://cdn.example/gone.js", "text"],
  ]);
  const page = new JSDOM(result.content).window.document;
  const doc = decodePoster(page.querySelector("details.visual-replay iframe").getAttribute("srcdoc"));
  const saved = [...doc.matchAll(/src="data:text\/javascript;base64,([A-Za-z0-9+/=]+)"/g)].map((found) => Buffer.from(found[1], "base64").toString("utf8"));
  assert.deepEqual(saved, ["window.Chart = function () {};"]);
  assert.ok(!doc.includes(replay.CHART_JS_URL));
  assert.match(page.querySelector("details.visual-replay .visual-note").textContent, /saved in this file, except those from cdn\.example, which load from the web\.$/);
  assert.ok(result.warnings.includes("1 file the interactive versions need (a library or a font) could not be saved in the export; it loads from the web when a visual runs."), result.warnings.join("\n"));
});

test("a ChatGPT export redraws its chart from the conversation data", async (t) => {
  const spec = {
    chartType: "bar",
    meta: { title: "Orbit Notes sync backlog" },
    xKey: "day",
    series: [{ dataKey: "open", label: "Open items" }],
    data: [{ day: "Mon", open: 4 }, { day: "Tue", open: 2 }],
  };
  const { run, fetches } = loadExport(t, {
    site: "chatgpt",
    url: `https://chatgpt.com/c/${CONVERSATION_ID}`,
    html: fixture("chatgpt"),
    fetchMap: {
      "/api/auth/session": { body: { accessToken: "token-1" } },
      [`/backend-api/conversation/${CONVERSATION_ID}`]: {
        body: {
          // The page names the message showing the chart (the fixture's id).
          current_node: SHOWN,
          mapping: {
            n1: { id: "n1", parent: null, children: [SHOWN], message: { author: { role: "user" }, content: { parts: ["plot"] } } },
            [SHOWN]: { id: SHOWN, parent: "n1", message: { id: SHOWN, author: { role: "assistant" }, content: { parts: [`Here. genui${JSON.stringify({ chart: { content: spec } })}`] } } },
          },
        },
      },
    },
    beforeCollect: (window) => {
      markVisuals(window.document, "[data-conversation-component='learning']");
      window.document.querySelector("[data-chart-content-reference]").setAttribute("data-chat-exporter-visual", "v9-0");
    },
  });
  const result = await run();
  assert.equal(fetches[1].init.headers.Authorization, "Bearer token-1");
  // Review C10/G7: every read can be given up.
  assert.ok(fetches.every((entry) => entry.init.signal && typeof entry.init.signal.aborted === "boolean"));
  // The redraw also shows the chart's title and notes, which the picture leaves out.
  assert.equal(new JSDOM(result.content).window.document.querySelector(".visual-replay-frame").getAttribute("style"), "height:536px");
  const page = new JSDOM(result.content).window.document;
  const frames = page.querySelectorAll("details.visual-replay iframe");
  assert.equal(frames.length, 1, "the chart only; the learning module is built into ChatGPT");
  const doc = decodePoster(frames[0].getAttribute("srcdoc"));
  assert.ok(doc.includes(replay.CHART_JS_URL));
  assert.ok(doc.includes('"open":4'));
  assert.ok(!result.warnings.some((warning) => /interactive/.test(warning)), result.warnings.join("\n"));
});

test("a Gemini export opens the app's code view, reads the file and puts the preview back", async (t) => {
  const file = "<!DOCTYPE html><html><head><title>Planner</title></head><body><script>localStorage.setItem('a', '1')</script></body></html>";
  const states = [];
  let chip;
  const { run, messages, window } = loadExport(t, {
    site: "gemini",
    url: "https://gemini.google.com/app/0000000000000001",
    html: fixture("gemini"),
    worker: (message) => {
      if (message.kind !== "read-canvas-code") return undefined;
      states.push(chip.querySelector(".monaco-editor") ? "editor open" : "no editor");
      return { ok: true, code: file };
    },
    beforeCollect: (window) => {
      [chip] = [...window.document.querySelectorAll("immersive-entry-chip")];
      markVisuals(window.document, "immersive-entry-chip");
      // Gemini's toggle: Code shows the editor, Preview the frame.
      const [code, preview] = chip.querySelectorAll("mat-button-toggle");
      const select = (on, off) => {
        on.classList.add("mat-button-toggle-checked");
        off.classList.remove("mat-button-toggle-checked");
      };
      code.querySelector("button").addEventListener("click", () => {
        select(code, preview);
        const editor = window.document.createElement("div");
        editor.className = "monaco-editor";
        chip.querySelector(".iframe-wrapper").appendChild(editor);
      });
      preview.querySelector("button").addEventListener("click", () => {
        select(preview, code);
        chip.querySelector(".monaco-editor").remove();
      });
    },
  });
  const result = await run();
  assert.deepEqual(states, ["editor open"]);
  assert.deepEqual(messages.filter((message) => message.kind === "read-canvas-code").map((message) => message.key), ["v1-0"]);
  const [code, preview] = chip.querySelectorAll("mat-button-toggle");
  assert.ok(preview.classList.contains("mat-button-toggle-checked") && !code.classList.contains("mat-button-toggle-checked"), "the preview is shown again");
  assert.equal(window.document.querySelector(".monaco-editor"), null);
  const page = new JSDOM(result.content).window.document;
  const doc = decodePoster(page.querySelector("details.visual-replay iframe").getAttribute("srcdoc"));
  assert.ok(doc.startsWith("<!DOCTYPE html><html><head><script>"), "the storage stand-in comes first");
  assert.ok(doc.endsWith("<title>Planner</title></head><body><script>localStorage.setItem('a', '1')</script></body></html>"));
  assert.match(page.querySelector("details.visual-replay .visual-note").textContent, /Parts that need Gemini itself/);
});

test("opening another conversation while the replays are read stops the export", async (t) => {
  const org = "00000000-0000-4000-8000-0000000000b2";
  let loaded;
  const { run } = loadExport(t, {
    site: "claude",
    url: `https://claude.ai/chat/${CONVERSATION_ID}`,
    html: fixture("claude"),
    fetchMap: {
      "/api/organizations": { body: [{ uuid: org }] },
      [`/api/organizations/${org}/chat_conversations/${CONVERSATION_ID}?tree=True&rendering_mode=messages&render_all_tools=true`]: {
        body: claudeData("Orbit notes sync backlog", "<p>x</p>"),
      },
    },
    onFetch: (address) => {
      if (address === "/api/organizations") {
        loaded.history.pushState({}, "", "/chat/00000000-0000-4000-8000-0000000000ff");
      }
    },
    beforeCollect: (window) => {
      loaded = window;
      markVisuals(window.document, "[data-mcp-app-row]");
    },
  });
  await assert.rejects(run(), /Another conversation was opened in this tab/);
});

// Review round 1 (Codex C5/C6, Gemini G2/G6): the Gemini read in harder cases.
function geminiExport(t, { answers, adjust, later }) {
  let chip;
  let clicks = 0;
  const loaded = loadExport(t, {
    site: "gemini",
    url: "https://gemini.google.com/app/0000000000000002",
    html: fixture("gemini"),
    worker: (message) => (message.kind === "read-canvas-code" ? answers.shift() || { ok: false, reason: "no code" } : undefined),
    beforeCollect: (window) => {
      [chip] = [...window.document.querySelectorAll("immersive-entry-chip")];
      markVisuals(window.document, "immersive-entry-chip");
      const [code, preview] = chip.querySelectorAll("mat-button-toggle");
      const select = (on, off) => {
        on.classList.add("mat-button-toggle-checked");
        off.classList.remove("mat-button-toggle-checked");
      };
      code.querySelector("button").addEventListener("click", () => {
        clicks += 1;
        select(code, preview);
        const editor = window.document.createElement("div");
        editor.className = "monaco-editor";
        chip.querySelector(".iframe-wrapper").appendChild(editor);
      });
      preview.querySelector("button").addEventListener("click", () => {
        clicks += 1;
        select(preview, code);
        const editor = chip.querySelector(".monaco-editor");
        if (editor) editor.remove();
      });
      if (adjust) adjust(chip);
    },
    afterExtract: () => { if (later) later(chip); },
  });
  return { ...loaded, chip: () => chip, clicks: () => clicks };
}

test("a Gemini React app is not replayed as a page, and the preview comes back", async (t) => {
  const run = geminiExport(t, { answers: [{ ok: true, code: "export default function App() { return <div/>; }", language: "javascript" }] });
  const result = await run.run();
  assert.equal(new JSDOM(result.content).window.document.querySelectorAll("details.visual-replay").length, 0);
  assert.ok(result.warnings.includes("1 visual has no interactive version: its code could not be read from the site or cannot run here."), result.warnings.join("\n"));
  assert.equal(run.clicks(), 2, "Code, then Preview again");
  assert.ok(run.chip().querySelector("mat-button-toggle[value='preview']").classList.contains("mat-button-toggle-checked"));
});

test("a Gemini editor that fills late is read again", async (t) => {
  const file = "<!doctype html><html><body>late</body></html>";
  const run = geminiExport(t, { answers: [{ ok: false, reason: "no code" }, { ok: true, code: " " }, { ok: true, code: file, language: "html" }] });
  const result = await run.run();
  assert.equal(run.messages.filter((message) => message.kind === "read-canvas-code").length, 3);
  const doc = decodePoster(new JSDOM(result.content).window.document.querySelector("details.visual-replay iframe").getAttribute("srcdoc"));
  assert.ok(doc.endsWith("<body>late</body></html>"));
});

test("a Gemini chip that is not the visual's, or whose view is unknown, is left alone", async (t) => {
  for (const later of [
    (chip) => { chip.querySelector(".title").textContent = "Another app"; },
    (chip) => {
      chip.querySelectorAll("mat-button-toggle").forEach((toggle) => toggle.classList.remove("mat-button-toggle-checked"));
      chip.querySelectorAll("mat-button-toggle button").forEach((button) => button.setAttribute("aria-checked", "false"));
    },
  ]) {
    const run = geminiExport(t, { answers: [{ ok: true, code: "<!doctype html><p>x</p>", language: "html" }], later });
    const result = await run.run();
    assert.equal(run.clicks(), 0);
    assert.equal(run.messages.filter((message) => message.kind === "read-canvas-code").length, 0);
    assert.equal(new JSDOM(result.content).window.document.querySelectorAll("details.visual-replay").length, 0);
  }
});

// Codex re-check: a chip that changes while its code is read gives no replay,
// and the worker is told which visual it reads.
test("a Gemini chip replaced during the read gives no replay", async (t) => {
  let chipRef;
  const run = geminiExport(t, {
    answers: [{ ok: true, code: "<!doctype html><p>replacement</p>", language: "html" }],
    adjust: (chip) => {
      chipRef = chip;
      chip.querySelector("mat-button-toggle[value='code'] button").addEventListener("click", () => {
        chipRef.querySelector(".title").textContent = "Another app";
      });
    },
  });
  const result = await run.run();
  const reads = run.messages.filter((message) => message.kind === "read-canvas-code");
  assert.ok(reads.length <= 1);
  reads.forEach((message) => assert.equal(message.title, "Orbit Notes Planner"));
  assert.equal(new JSDOM(result.content).window.document.querySelectorAll("details.visual-replay").length, 0);
});

// Codex final pass: a regenerated answer's chart never stands in for the one
// the page shows.
test("a ChatGPT chart comes from the message the page shows, not the API's current revision", async (t) => {
  const chart = (pending) => `genui${JSON.stringify({ chart: { content: { chartType: "bar", meta: { title: "Orbit Notes sync backlog" }, xKey: "day", series: [{ dataKey: "pending" }], data: [{ day: "Day 1", pending }] } } })}`;
  const mapping = {
    n1: { id: "n1", parent: null, children: [SHOWN, "sibling"], message: { author: { role: "user" }, content: { parts: ["plot"] } } },
    [SHOWN]: { id: SHOWN, parent: "n1", message: { id: SHOWN, author: { role: "assistant" }, content: { parts: [chart(120)] } } },
    sibling: { id: "sibling", parent: "n1", message: { id: "sibling", author: { role: "assistant" }, content: { parts: [chart(730)] } } },
  };
  const exportWith = async (html) => {
    const { run } = loadExport(t, {
      site: "chatgpt",
      url: `https://chatgpt.com/c/${CONVERSATION_ID}`,
      html,
      fetchMap: {
        "/api/auth/session": { body: { accessToken: "token-1" } },
        [`/backend-api/conversation/${CONVERSATION_ID}`]: { body: { current_node: "sibling", mapping } },
      },
      beforeCollect: (window) => window.document.querySelector("[data-chart-content-reference]").setAttribute("data-chat-exporter-visual", "v9-0"),
    });
    return new JSDOM((await run()).content).window.document;
  };
  const page = await exportWith(fixture("chatgpt"));
  const doc = decodePoster(page.querySelector("details.visual-replay iframe").getAttribute("srcdoc"));
  assert.ok(doc.includes('"pending":120') && !doc.includes("730"), "the shown revision's data");
  // Without the page's message id, a branched conversation cannot tell: picture only.
  const anonymous = await exportWith(fixture("chatgpt").replace(/data-chatgpt-selection-message-id="[^"]*"/g, ""));
  assert.equal(anonymous.querySelectorAll("details.visual-replay").length, 0);
});

test("the offline note names libraries that module code still imports from the web", async (t) => {
  const org = "00000000-0000-4000-8000-0000000000b2";
  const code = `<script src="${replay.CHART_JS_URL}"></script><script type="module">import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js"; draw(THREE);</script>`;
  const { run } = loadExport(t, {
    site: "claude",
    url: `https://claude.ai/chat/${CONVERSATION_ID}`,
    html: fixture("claude"),
    options: { embedVisualLibraries: true },
    fetchMap: {
      "/api/organizations": { body: [{ uuid: org }] },
      [`/api/organizations/${org}/chat_conversations/${CONVERSATION_ID}?tree=True&rendering_mode=messages&render_all_tools=true`]: { body: claudeData("Orbit notes sync backlog", code) },
    },
    worker: (message) => (message.kind === "replay-fetch" ? { ok: true, text: "window.Chart = 1;", url: message.url } : undefined),
    beforeCollect: (window) => markVisuals(window.document, "[data-mcp-app-row]"),
  });
  const result = await run();
  const note = new JSDOM(result.content).window.document.querySelector("details.visual-replay .visual-note").textContent;
  assert.match(note, /Its libraries are saved in this file, except those from cdn\.jsdelivr\.net, which load from the web\.$/);
  assert.ok(result.warnings.some((warning) => /^1 file the interactive versions need \(a library or a font\) could not be saved/.test(warning)), result.warnings.join("\n"));
});
