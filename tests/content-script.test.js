const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const exporter = require("../src/exporter-core.js");
const { DEFAULTS } = require("../src/options-defaults.js");
const { JSDOM } = require("./dom-helpers.js");

for (const boldTurnLabels of [false, true]) {
  test(`content script passes boldTurnLabels=${boldTurnLabels} to extraction`, async (t) => {
    const dom = new JSDOM(
      `<title>Content options</title><main><article data-message-author-role="assistant"><h1>Heading</h1></article></main>`,
      { url: "https://chatgpt.com/c/options", runScripts: "outside-only" },
    );
    t.after(() => dom.window.close());
    const options = { ...DEFAULTS, boldTurnLabels };
    dom.window.ChatMarkdownExporterOptions = { loadOptions: async () => options };
    dom.window.ChatMarkdownExporterContent = { __version: 5 };
    dom.window.ChatMarkdownExporter = {
      ...exporter,
      collectVirtualizedConversation: async () => ({ snapshots: [], stats: {} }),
      extractConversation: (document, extractionOptions) => {
        assert.equal(extractionOptions.boldTurnLabels, boldTurnLabels);
        return exporter.extractConversation(document, extractionOptions);
      },
    };
    dom.window.eval(fs.readFileSync(path.join(__dirname, "..", "src", "content-script.js"), "utf8"));
    assert.equal(dom.window.ChatMarkdownExporterContent.__version, 6);
    const result = await dom.window.ChatMarkdownExporterContent.exportCurrentConversation();
    assert.match(result.markdown, boldTurnLabels ? /^\*\*Assistant\*\*\n\n## Heading$/m : /^### Assistant\n\n#### Heading$/m);
    assert.equal(result.messageCount, 1);
  });
}
