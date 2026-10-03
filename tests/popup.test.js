const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("./dom-helpers.js");
const exporter = require("../src/exporter-core.js");

function loadPopup(t, sendMessage) {
  const dom = new JSDOM(fs.readFileSync(path.join(__dirname, "..", "popup.html"), "utf8"), { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  dom.window.ChatMarkdownExporter = exporter;
  dom.window.chrome = {
    tabs: { query: async () => [{ id: 1, url: "https://chatgpt.com/c/test" }] },
    runtime: { sendMessage, onMessage: { addListener: () => {} } },
  };
  dom.window.eval(fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8"));
  dom.window.document.getElementById("export-button").click();
  return dom.window.document;
}

for (const [outcome, expected] of [
  ["saved", "Exported 2 messages (1.0 KB) from ChatGPT."],
  ["cancelled", "Export cancelled: the file was not saved."],
  ["failed", "Download failed (FILE_FAILED)."],
  ["pending", "Download started. Finish the Save As dialog to save the file."],
]) {
  test(`popup reports ${outcome} and retains export warnings`, async (t) => {
    const doc = loadPopup(t, async () => ({ ok: true, outcome, reason: "FILE_FAILED", messageCount: 2, byteLength: 1024, warnings: ["Partial capture"] }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(doc.getElementById("status").textContent, expected);
    assert.equal(doc.getElementById("warnings").textContent, "Partial capture");
    assert.equal(doc.getElementById("warnings-panel").hidden, false);
    assert.equal(doc.getElementById("export-button").disabled, false);
  });
}

for (const message of [
  "The message port closed before a response was received.",
  "A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received",
  "Could not establish connection. Receiving end does not exist.",
]) {
  test(`popup gives a neutral status for: ${message}`, async (t) => {
    const doc = loadPopup(t, async () => { throw new Error(message); });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(doc.getElementById("status").textContent, "The export may still be in Chrome's downloads. Check there for its status.");
    assert.equal(doc.getElementById("export-button").disabled, false);
  });
}

test("popup retains ordinary error messages", async (t) => {
  const doc = loadPopup(t, async () => { throw new Error("Permission denied"); });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(doc.getElementById("status").textContent, "Permission denied");
});
