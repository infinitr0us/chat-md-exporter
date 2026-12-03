const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const exporter = require("../src/exporter-core.js");
const { DEFAULTS } = require("../src/options-defaults.js");
const { JSDOM } = require("./dom-helpers.js");

const CONTENT_SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "content-script.js"), "utf8");

function loadContentScript(t, html, options, extract) {
  const dom = new JSDOM(html, { url: "https://chatgpt.com/c/options", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  dom.window.ChatMarkdownExporterOptions = { loadOptions: async () => options };
  dom.window.ChatMarkdownExporterContent = { __version: 5 };
  dom.window.chrome = { runtime: { getManifest: () => ({ version: "9.9.9" }) } };
  dom.window.ChatMarkdownExporter = {
    ...exporter,
    collectVirtualizedConversation: async () => ({ snapshots: [], stats: {} }),
    extractConversation: (document, extractionOptions) => {
      if (extract) extract(extractionOptions);
      return exporter.extractConversation(document, extractionOptions);
    },
  };
  dom.window.eval(CONTENT_SOURCE);
  assert.equal(dom.window.ChatMarkdownExporterContent.__version, 13);
  return dom;
}

for (const boldTurnLabels of [false, true]) {
  test(`content script passes boldTurnLabels=${boldTurnLabels} to extraction`, async (t) => {
    const dom = loadContentScript(
      t,
      `<title>Content options</title><main><article data-message-author-role="assistant"><h1>Heading</h1></article></main>`,
      { ...DEFAULTS, boldTurnLabels },
      (extractionOptions) => assert.equal(extractionOptions.boldTurnLabels, boldTurnLabels),
    );
    const result = await dom.window.ChatMarkdownExporterContent.exportCurrentConversation();
    assert.equal(result.format, "markdown");
    assert.match(result.content, boldTurnLabels ? /^\*\*Assistant\*\*\n\n## Heading$/m : /^### Assistant\n\n#### Heading$/m);
    assert.match(result.filename, /\.md$/);
    assert.equal(result.messageCount, 1);
  });
}

test("content script exports HTML when asked, with the HTML renderer the worker injected", async (t) => {
  const dom = loadContentScript(
    t,
    `<title>Content options</title><main><article data-message-author-role="user"><p>q</p></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>Answer <span class="katex"><math><semantics><mrow></mrow><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span>.</p></div></article></main>`,
    { ...DEFAULTS },
    (extractionOptions) => assert.equal(extractionOptions.target, "html"),
  );
  const missing = await dom.window.ChatMarkdownExporterContent.exportCurrentConversation({ format: "html" }).catch((error) => error);
  assert.match(String(missing && missing.message), /HTML exporter was not loaded/);

  const { libraries } = require("./html-helpers.js");
  const htmlExport = require("../src/html-export.js");
  dom.window.ChatMarkdownExporterHtml = {
    ...htmlExport,
    serializeHtml: (conversation, options) => htmlExport.serializeHtml(conversation, { ...libraries(), ...options }),
  };
  const result = await dom.window.ChatMarkdownExporterContent.exportCurrentConversation({ format: "html" });
  assert.equal(result.format, "html");
  assert.match(result.filename, /\.html$/);
  assert.match(result.content, /^<!doctype html>/);
  assert.match(result.content, /<meta name="generator" content="Chat Markdown Exporter 9\.9\.9">/);
  assert.match(result.content, /<math><semantics><msup><mi>x<\/mi>[\s\S]*<annotation encoding="application\/x-tex">x\^2<\/annotation><\/semantics><\/math>/);
});

// Live test 2026-12-02: after picturing, ChatGPT was left showing the visual
// instead of the reader's place, because scrollIntoView moved an ancestor the
// scan does not track.
test("picturing a visual puts every scrolled ancestor back and sends the visual's box", async (t) => {
  const dom = new JSDOM(
    `<title>Pictures</title><main><div id="outer"><div id="thread"><article data-message-author-role="assistant"><div class="markdown"><p>Chart:</p>` +
      `<svg id="chart" role="img" aria-label="Growth" width="600" height="300"><text>A</text><text>B</text><rect></rect><rect></rect><rect></rect><rect></rect><rect></rect></svg></div></article></div></div></main>`,
    { url: "https://chatgpt.com/c/pictures", runScripts: "outside-only", pretendToBeVisual: true },
  );
  t.after(() => dom.window.close());
  const { document } = dom.window;
  // jsdom has no layout: give the two ancestors scroll offsets and the chart a box.
  const offsets = {};
  const restored = [];
  for (const id of ["outer", "thread"]) {
    const node = document.getElementById(id);
    offsets[id] = { left: 0, top: id === "thread" ? 900 : 0 };
    Object.defineProperty(node, "scrollTop", { get: () => offsets[id].top, set: (value) => { offsets[id].top = value; } });
    Object.defineProperty(node, "scrollLeft", { get: () => offsets[id].left, set: (value) => { offsets[id].left = value; } });
    node.scrollTo = ({ left, top, behavior }) => {
      restored.push({ id, top, behavior });
      offsets[id] = { left, top };
    };
  }
  const chart = document.getElementById("chart");
  chart.getBoundingClientRect = () => ({ left: 100, top: 200, right: 700, bottom: 500, width: 600, height: 300 });
  chart.scrollIntoView = (options) => {
    assert.equal(options.behavior, "instant");
    offsets.thread.top = 1500;
    offsets.outer.top = 40;
  };

  const messages = [];
  dom.window.ChatMarkdownExporterOptions = { loadOptions: async () => ({ ...DEFAULTS }) };
  dom.window.chrome = {
    runtime: {
      getManifest: () => ({ version: "9.9.9" }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.kind === "capture-visual") {
          return { ok: true, dataUrl: "data:image/png;base64,iVBORw0KGgo=" };
        }
        return undefined;
      },
    },
  };
  let pictured;
  dom.window.ChatMarkdownExporter = {
    ...exporter,
    collectVirtualizedConversation: async (options) => {
      assert.equal(options.includeThinking, DEFAULTS.includeThinking);
      chart.setAttribute("data-chat-exporter-visual", "v1-0");
      pictured = await options.captureVisual(chart, "v1-0");
      return { snapshots: [], stats: {}, pictures: pictured ? { "v1-0": pictured } : {} };
    },
  };
  const { libraries } = require("./html-helpers.js");
  const htmlExport = require("../src/html-export.js");
  dom.window.ChatMarkdownExporterHtml = {
    ...htmlExport,
    serializeHtml: (conversation, options) => htmlExport.serializeHtml(conversation, { ...libraries(), ...options }),
  };
  dom.window.eval(CONTENT_SOURCE);
  const result = await dom.window.ChatMarkdownExporterContent.exportCurrentConversation({ format: "html" });

  assert.equal(JSON.stringify(pictured), JSON.stringify({ dataUrl: "data:image/png;base64,iVBORw0KGgo=", width: 600, height: 300 }));
  const capture = messages.find((message) => message.kind === "capture-visual");
  // The message was built in the page's realm.
  assert.deepEqual(JSON.parse(JSON.stringify(capture.rect)), { left: 100, top: 200, width: 600, height: 300 });
  // The worker pictures only while the tab still shows this page (Codex review 2026-12-03).
  assert.equal(capture.page, "https://chatgpt.com/c/pictures");
  assert.deepEqual(offsets, { outer: { left: 0, top: 0 }, thread: { left: 0, top: 900 } });
  assert.deepEqual(restored.map(({ id, behavior }) => `${id}:${behavior}`).sort(), ["outer:instant", "thread:instant"]);
  assert.match(result.content, /<img class="visual-picture" src="data:image\/png;base64,iVBORw0KGgo="/);
});

// Review 2026-12-02: the crop must not take in what covers the visual (a
// sticky header, the composer with a draft), and the pictures together stay
// below Chrome's message size limit.
async function pictureWith(t, { hitAt, dataUrl = "data:image/png;base64,iVBORw0KGgo=", charts = 1, onCapture = null, rectAt = null, beforeCollect = null }) {
  const svg = (index) => `<svg id="chart${index}" role="img" aria-label="Chart ${index}" width="600" height="300"><text>A</text><text>B</text><rect></rect><rect></rect><rect></rect><rect></rect><rect></rect></svg>`;
  const dom = new JSDOM(
    `<title>Pictures</title><header id="header">Title</header><main><article data-message-author-role="assistant"><div class="markdown"><p>Charts:</p>` +
      `${Array.from({ length: charts }, (_, index) => svg(index)).join("")}</div></article></main><form id="composer"><textarea>draft</textarea></form>`,
    { url: "https://chatgpt.com/c/covered", runScripts: "outside-only", pretendToBeVisual: true },
  );
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const nodes = [...document.querySelectorAll("svg")];
  // The chart being pictured is the one scrolled into view.
  let current = nodes[0];
  // rectAt(block) gives the box after scrollIntoView({ block }); a fixed box otherwise.
  let block = "center";
  for (const node of nodes) {
    node.getBoundingClientRect = () => (rectAt ? rectAt(block) : { left: 100, top: 200, right: 700, bottom: 500, width: 600, height: 300 });
    node.scrollIntoView = (options) => { current = node; block = (options && options.block) || "start"; };
  }
  document.elementFromPoint = (x, y) => hitAt(document, current, x, y);
  const messages = [];
  dom.window.ChatMarkdownExporterOptions = { loadOptions: async () => ({ ...DEFAULTS }) };
  dom.window.chrome = {
    runtime: {
      getManifest: () => ({ version: "9.9.9" }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.kind === "capture-visual" && onCapture) onCapture(dom.window);
        return message.kind === "capture-visual" ? { ok: true, dataUrl } : undefined;
      },
    },
  };
  const pictured = [];
  dom.window.ChatMarkdownExporter = {
    ...exporter,
    collectVirtualizedConversation: async (options) => {
      if (beforeCollect) beforeCollect(dom.window);
      const pictures = {};
      for (const [index, node] of nodes.entries()) {
        node.setAttribute("data-chat-exporter-visual", `v1-${index}`);
        const picture = await options.captureVisual(node, `v1-${index}`);
        pictured.push(picture);
        if (picture) pictures[`v1-${index}`] = picture;
      }
      return { snapshots: [], stats: {}, pictures };
    },
  };
  const { libraries } = require("./html-helpers.js");
  const htmlExport = require("../src/html-export.js");
  dom.window.ChatMarkdownExporterHtml = {
    ...htmlExport,
    serializeHtml: (conversation, options) => htmlExport.serializeHtml(conversation, { ...libraries(), ...options }),
  };
  dom.window.eval(CONTENT_SOURCE);
  let result;
  let error;
  try {
    result = await dom.window.ChatMarkdownExporterContent.exportCurrentConversation({ format: "html" });
  } catch (caught) {
    error = caught;
  }
  const rects = messages.filter((message) => message.kind === "capture-visual").map((message) => JSON.parse(JSON.stringify(message.rect)));
  return { rects, pictured, result, error };
}

// Codex final review 2026-12-02.
test("opening another conversation in the tab during an export takes no more pictures and saves nothing", async (t) => {
  const { rects, pictured, result, error } = await pictureWith(t, {
    hitAt: (_document, chart) => chart.querySelector("rect"),
    beforeCollect: (window) => window.history.pushState({}, "", "/c/another-chat"),
  });
  assert.deepEqual(rects, [], "no screenshot was asked for");
  assert.deepEqual(pictured, [null]);
  assert.equal(result, undefined);
  assert.match(String(error && error.message), /Another conversation was opened in this tab/);
});

test("a visual partly covered when centered is pictured whole from a higher position", async (t) => {
  // A round scroll-down button near the bottom of a 768 px window.
  const button = (x, y) => y >= 560 && y <= 600 && x >= 380 && x <= 420;
  const { rects, pictured } = await pictureWith(t, {
    rectAt: (block) => (block === "start"
      ? { left: 100, top: 72, right: 700, bottom: 372, width: 600, height: 300 }
      : { left: 100, top: 300, right: 700, bottom: 600, width: 600, height: 300 }),
    hitAt: (document, chart, x, y) => (button(x, y) ? document.getElementById("header") : chart.querySelector("rect")),
  });
  assert.deepEqual(rects, [{ left: 100, top: 72, width: 600, height: 300 }]);
  assert.equal(pictured[0].height, 300);
});

test("the crop leaves out a header and a composer covering the visual", async (t) => {
  const { rects } = await pictureWith(t, {
    hitAt: (document, chart, _x, y) => (y < 250 ? document.getElementById("header") : y > 440 ? document.querySelector("textarea") : chart.querySelector("rect")),
  });
  assert.equal(rects.length, 1);
  const [rect] = rects;
  assert.ok(rect.top >= 250 && rect.top < 256, `top ${rect.top}`);
  assert.ok(rect.top + rect.height <= 440 && rect.top + rect.height > 432, `bottom ${rect.top + rect.height}`);
  assert.equal(rect.left, 100);
  assert.equal(rect.width, 600);
});

// Codex re-check 2026-12-02.
test("a button-sized overlay or a cover in the side margin keeps its rows out of the crop", async (t) => {
  // A 30 px wide button between where 7 evenly spread columns would look.
  const narrow = await pictureWith(t, {
    hitAt: (document, chart, x, y) => (y > 420 && x >= 330 && x <= 360 ? document.getElementById("header") : chart.querySelector("rect")),
  });
  assert.equal(narrow.rects.length, 1);
  assert.ok(narrow.rects[0].top + narrow.rects[0].height <= 421, JSON.stringify(narrow.rects[0]));
  // A cover only over the box's left margin, below its corner.
  const side = await pictureWith(t, {
    hitAt: (document, chart, x, y) => (y > 400 && x < 110 ? document.getElementById("composer") : chart.querySelector("rect")),
  });
  assert.equal(side.rects.length, 1);
  assert.ok(side.rects[0].top + side.rects[0].height <= 401, JSON.stringify(side.rects[0]));
});

test("a cover that appears, or a window resize, while the screenshot is taken drops the picture", async (t) => {
  let covered = false;
  const appearing = await pictureWith(t, {
    hitAt: (document, chart, _x, y) => (covered && y > 300 ? document.getElementById("composer") : chart.querySelector("rect")),
    onCapture: () => { covered = true; },
  });
  assert.equal(appearing.rects.length, 1, "the screenshot was taken");
  assert.deepEqual(appearing.pictured, [null], "but not kept");

  const resized = await pictureWith(t, {
    hitAt: (_document, chart) => chart.querySelector("rect"),
    onCapture: (window) => { Object.defineProperty(window, "innerWidth", { configurable: true, value: window.innerWidth - 200 }); },
  });
  assert.deepEqual(resized.pictured, [null]);
});

test("the whole export is kept under the message limit by leaving out the largest pictures", async (t) => {
  const MB = 1024 * 1024;
  const dom = new JSDOM(`<title>Big</title><main><article data-message-author-role="assistant"><div class="markdown"><p>Big</p></div></article></main>`,
    { url: "https://chatgpt.com/c/big", runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  dom.window.ChatMarkdownExporterOptions = { loadOptions: async () => ({ ...DEFAULTS }) };
  dom.window.chrome = { runtime: { getManifest: () => ({ version: "9.9.9" }), sendMessage: async () => undefined } };
  const picture = (size) => ({ dataUrl: `data:image/png;base64,${"A".repeat(size)}`, width: 10, height: 10 });
  dom.window.ChatMarkdownExporter = {
    ...exporter,
    collectVirtualizedConversation: async () => ({ snapshots: [], stats: {}, pictures: { a: picture(2 * MB), b: picture(3 * MB), c: picture(4 * MB) } }),
  };
  const kept = [];
  dom.window.ChatMarkdownExporterHtml = {
    serializeHtml: (conversation, options) => {
      kept.push(Object.keys(options.visualImages).sort().join(","));
      const images = Object.values(options.visualImages).map((item) => item.dataUrl).join("");
      // Like the real renderer, the page lists the conversation's warnings.
      const warnings = [...(conversation.warnings || [])];
      return { html: "x".repeat(53 * MB) + images + warnings.join(""), warnings };
    },
  };
  dom.window.eval(CONTENT_SOURCE);
  const result = await dom.window.ChatMarkdownExporterContent.exportCurrentConversation({ format: "html" });
  // Each render carries the size warning, so the page measured is the page saved.
  assert.deepEqual(kept, ["a,b,c", "a"]);
  assert.ok(result.content.length < 56 * MB);
  assert.ok(result.warnings.some((warning) => /^2 pictures were left out/.test(warning)), result.warnings.join("\n"));
});

// Live test 2026-12-02: hit testing leaves out a box's rounded corners, which
// made a ChatGPT module lose its top and bottom rows to its own corners.
test("a visual's own rounded corners do not count as covered", async (t) => {
  const radius = 20;
  const { rects } = await pictureWith(t, {
    hitAt: (document, chart, x, y) => {
      const nearSide = x < 100 + radius || x > 700 - radius;
      const nearEnd = y < 200 + radius || y > 500 - radius;
      return nearSide && nearEnd ? document.querySelector("main") : chart.querySelector("rect");
    },
  });
  assert.deepEqual(rects, [{ left: 100, top: 200, width: 600, height: 300 }]);
});

test("a visual that is mostly covered is not pictured", async (t) => {
  const { rects, pictured } = await pictureWith(t, {
    hitAt: (document, chart, _x, y) => (y < 420 ? document.getElementById("composer") : chart),
  });
  assert.deepEqual(rects, []);
  assert.deepEqual(pictured, [null]);
});

test("pictures past the size budget are left out with a warning", async (t) => {
  const big = `data:image/png;base64,${"A".repeat(24 * 1024 * 1024)}`;
  const { pictured, result } = await pictureWith(t, { hitAt: (_document, chart) => chart, dataUrl: big, charts: 2 });
  assert.deepEqual(pictured, [null, null]);
  assert.ok(result.warnings.some((warning) => /^2 pictures were left out to keep the export within Chrome's size limit/.test(warning)), result.warnings.join("\n"));
});
