const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("./dom-helpers.js");
const exporter = require("../src/exporter-core.js");

function loadPopup(t, sendMessage) {
  const dom = new JSDOM(fs.readFileSync(path.join(__dirname, "..", "popup.html"), "utf8"), { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const messageListeners = [];
  dom.window.ChatMarkdownExporter = exporter;
  dom.window.chrome = {
    tabs: { query: async () => [{ id: 1, url: "https://chatgpt.com/c/test" }] },
    runtime: { sendMessage, onMessage: { addListener: (listener) => messageListeners.push(listener) } },
  };
  dom.window.eval(fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8"));
  dom.window.document.getElementById("export-button").click();
  const doc = dom.window.document;
  doc.deliver = (message) => messageListeners.forEach((listener) => listener(message));
  return doc;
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
]) {
  test(`popup gives a neutral status for: ${message}`, async (t) => {
    const doc = loadPopup(t, async () => { throw new Error(message); });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(doc.getElementById("status").textContent, "The export may still be in Chrome's downloads. Check there for its status.");
    assert.equal(doc.getElementById("export-button").disabled, false);
  });
}

// No listener received the request, so no export started: pointing at Chrome's
// downloads would send the user looking for a file that does not exist.
test("popup says the export did not start when no receiver exists", async (t) => {
  const doc = loadPopup(t, async () => { throw new Error("Could not establish connection. Receiving end does not exist."); });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    doc.getElementById("status").textContent,
    "The export could not start because the extension did not respond. Try again, or reload the extension at chrome://extensions.",
  );
});

test("popup says when it is waiting for the Save As dialog", async (t) => {
  const doc = loadPopup(t, () => new Promise(() => {}));
  await new Promise((resolve) => setImmediate(resolve));
  doc.deliver({ kind: "export-progress", info: { snapshotCount: 4, passes: 2, phase: "finalize" } });
  doc.deliver({ kind: "export-progress", info: { phase: "saving" } });
  assert.equal(doc.getElementById("status").textContent, "Waiting for you to choose where to save the file.");
});

test("popup retains ordinary error messages", async (t) => {
  const doc = loadPopup(t, async () => { throw new Error("Permission denied"); });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(doc.getElementById("status").textContent, "Permission denied");
});
