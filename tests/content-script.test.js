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
  assert.equal(dom.window.ChatMarkdownExporterContent.__version, 7);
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
