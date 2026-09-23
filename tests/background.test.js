const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const BACKGROUND_PATH = path.join(__dirname, "..", "src", "background.js");
const OFFSCREEN_PATH = path.join(__dirname, "..", "offscreen.js");

const EXPORT_RESULT = {
  markdown: "# Conversation",
  filename: "chat.md",
  messageCount: 2,
  warnings: [],
  saveAs: false,
};

// Builds a Chrome API mock that intentionally omits chrome.offscreen.hasDocument,
// matching the Chrome 116-149 surface the manifest advertises support for.
function createChromeMock(overrides = {}) {
  const listeners = { message: [], determiningFilename: [], changed: [], erased: [] };
  const sentMessages = [];
  const sessionData = {};
  const state = {
    createDocumentCalls: 0,
    createDocumentGate: null,
    contexts: [],
    downloadCalls: [],
    nextDownloadId: 1,
    failDownload: null,
  };
  const chrome = {
    runtime: {
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      sendMessage: async (message) => {
        sentMessages.push(message);
        if (message.kind === "create-blob-url") {
          return { url: `blob:mock-${sentMessages.length}` };
        }
        if (message.kind === "revoke-blob-url") {
          return { ok: true };
        }
        return undefined;
      },
      getURL: (relativePath) => `chrome-extension://mock/${relativePath}`,
      getContexts: async () => state.contexts,
    },
    scripting: {
      executeScript: async (details) => {
        if (details.func) {
          const source = details.func.toString();
          if (source.includes("__version")) {
            return [{ result: true }]; // core already current in the tab
          }
          return [{ result: overrides.exportResult || EXPORT_RESULT }];
        }
        return [{}];
      },
    },
    downloads: {
      onDeterminingFilename: {
        addListener: (fn) => listeners.determiningFilename.push(fn),
        removeListener: (fn) => {
          listeners.determiningFilename = listeners.determiningFilename.filter((item) => item !== fn);
        },
      },
      onChanged: { addListener: (fn) => listeners.changed.push(fn) },
      onErased: { addListener: (fn) => listeners.erased.push(fn) },
      download: async (options) => {
        state.downloadCalls.push(options);
        if (state.failDownload) {
          throw new Error(state.failDownload);
        }
        if (state.rejectFilename && state.rejectFilename.test(options.filename)) {
          throw new Error("Invalid filename");
        }
        const id = state.nextDownloadId;
        state.nextDownloadId += 1;
        return id;
      },
    },
    offscreen: {
      createDocument: async () => {
        state.createDocumentCalls += 1;
        if (state.createDocumentGate) {
          await state.createDocumentGate;
        }
        state.contexts = [{ contextType: "OFFSCREEN_DOCUMENT" }];
      },
    },
    storage: {
      session: {
        get: async (key) => (key in sessionData ? { [key]: sessionData[key] } : {}),
        set: async (values) => {
          Object.assign(sessionData, values);
        },
      },
    },
  };
  return { chrome, listeners, sentMessages, sessionData, state };
}

function loadBackground(mock) {
  const sandbox = { chrome: mock.chrome, console, TextEncoder, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  const source = fs.readFileSync(BACKGROUND_PATH, "utf8");
  new vm.Script(source, { filename: "background.js" }).runInContext(sandbox);
  return mock.listeners.message[0];
}

function startExport(handler, tabId) {
  return new Promise((resolve) => {
    const keepChannelOpen = handler({ kind: "start-export", tabId }, {}, resolve);
    assert.equal(keepChannelOpen, true, "handler must keep the response channel open");
  });
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("export flow works on the Chrome 116-149 surface (no offscreen.hasDocument)", async () => {
  const mock = createChromeMock();
  const handler = loadBackground(mock);

  const response = await startExport(handler, 7);

  assert.equal(response.ok, true);
  assert.equal(response.messageCount, 2);
  assert.equal(mock.state.createDocumentCalls, 1);
  assert.equal(mock.state.downloadCalls.length, 1);
  assert.match(mock.state.downloadCalls[0].url, /^blob:mock-/);
  assert.deepEqual(
    Object.keys(mock.sessionData.activeDownloads || {}),
    ["1"],
    "download bookkeeping is persisted for restart-safe cleanup",
  );
});

test("concurrent exports share a single offscreen document creation", async () => {
  const mock = createChromeMock();
  let releaseGate;
  mock.state.createDocumentGate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const handler = loadBackground(mock);

  const first = startExport(handler, 1);
  const second = startExport(handler, 2);
  await flushMicrotasks();
  releaseGate();
  const [firstResponse, secondResponse] = await Promise.all([first, second]);

  assert.equal(firstResponse.ok, true);
  assert.equal(secondResponse.ok, true);
  assert.equal(mock.state.createDocumentCalls, 1, "creation must not race");
});

test("a second export on the same tab is rejected while one is running", async () => {
  const mock = createChromeMock();
  let releaseGate;
  mock.state.createDocumentGate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const handler = loadBackground(mock);

  const first = startExport(handler, 5);
  const secondResponse = await startExport(handler, 5);
  releaseGate();
  const firstResponse = await first;

  assert.equal(secondResponse.ok, false);
  assert.match(secondResponse.error, /already running/);
  assert.equal(firstResponse.ok, true);
});

test("cleanup after a simulated worker restart falls back to storage.session", async () => {
  const mock = createChromeMock();
  mock.sessionData.activeDownloads = { 9: "blob:mock-orphan" };
  loadBackground(mock); // fresh globals — the in-memory Maps are empty

  mock.listeners.changed[0]({ id: 9, state: { current: "complete" } });
  await flushMicrotasks();
  await flushMicrotasks();

  const revoke = mock.sentMessages.find((message) => message.kind === "revoke-blob-url");
  assert.ok(revoke, "expected the orphaned blob URL to be revoked");
  assert.equal(revoke.url, "blob:mock-orphan");
  assert.equal("9" in (mock.sessionData.activeDownloads || {}), false);
});

test("a failed download revokes the blob URL immediately and keeps no bookkeeping", async () => {
  const mock = createChromeMock();
  mock.state.failDownload = "Download canceled by user";
  const handler = loadBackground(mock);

  const response = await startExport(handler, 3);

  assert.equal(response.ok, false);
  assert.match(response.error, /canceled/);
  const revoke = mock.sentMessages.find((message) => message.kind === "revoke-blob-url");
  assert.ok(revoke, "expected an immediate revoke");
  assert.equal(Object.keys(mock.sessionData.activeDownloads || {}).length, 0);
});

test("offscreen document revokes URLs, closes itself when empty, and expires orphans", () => {
  const revoked = [];
  const timers = new Map();
  let nextTimerId = 1;
  let closeCalls = 0;
  let listener = null;
  const sandbox = {
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => { listener = fn; } },
      },
    },
    URL: {
      createObjectURL: () => "blob:offscreen-mock",
      revokeObjectURL: (url) => revoked.push(url),
    },
    Blob: function Blob() {},
    window: {
      close: () => {
        closeCalls += 1;
      },
    },
    setTimeout: (fn) => {
      const id = nextTimerId;
      nextTimerId += 1;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    console,
  };
  vm.createContext(sandbox);
  const source = fs.readFileSync(OFFSCREEN_PATH, "utf8");
  new vm.Script(source, { filename: "offscreen.js" }).runInContext(sandbox);

  let response;
  listener({ kind: "create-blob-url", markdown: "# x" }, {}, (r) => { response = r; });
  assert.equal(response.url, "blob:offscreen-mock");

  listener({ kind: "revoke-blob-url", url: "blob:offscreen-mock" }, {}, (r) => { response = r; });
  assert.deepEqual(revoked, ["blob:offscreen-mock"]);
  assert.equal(closeCalls, 1, "document closes itself once no URLs remain");

  // A duplicate revoke is a no-op (no double close).
  listener({ kind: "revoke-blob-url", url: "blob:offscreen-mock" }, {}, () => {});
  assert.equal(closeCalls, 1);

  // A URL the worker never revokes expires on its own timer instead of leaking.
  listener({ kind: "create-blob-url", markdown: "# y" }, {}, () => {});
  assert.equal(timers.size, 1, "expiry timer armed");
  for (const fire of timers.values()) {
    fire();
  }
  assert.equal(revoked.length, 2, "orphaned URL expired");
  assert.equal(closeCalls, 2);
});

test("the filename listener is registered only while one of our downloads is pending", async () => {
  const mock = createChromeMock();
  const handler = loadBackground(mock);
  assert.equal(mock.listeners.determiningFilename.length, 0, "idle worker must not join filename arbitration");

  const response = await startExport(handler, 11);
  assert.equal(response.ok, true);
  assert.equal(mock.listeners.determiningFilename.length, 1, "listener present while our download is pending");

  // Another extension's / the user's download is left alone.
  let unrelated;
  mock.listeners.determiningFilename[0]({ url: "https://example.com/file.zip" }, (s) => { unrelated = s; });
  assert.equal(unrelated, undefined);
  assert.equal(mock.listeners.determiningFilename.length, 1);

  let suggested;
  const ourUrl = mock.state.downloadCalls[0].url;
  mock.listeners.determiningFilename[0]({ url: ourUrl }, (s) => { suggested = s; });
  assert.equal(suggested.filename, "chat.md");
  assert.equal(suggested.conflictAction, "uniquify");
  // Removing the listener inside its own callback would cancel the pending
  // suggestion, so it stays until the download reaches a terminal state.
  assert.equal(mock.listeners.determiningFilename.length, 1);

  mock.listeners.changed[0]({ id: 1, state: { current: "complete" } });
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(mock.listeners.determiningFilename.length, 0, "listener removed once nothing is pending");
});

test("a filename Chrome rejects as invalid falls back to a safe name instead of failing the export", async () => {
  const mock = createChromeMock({ exportResult: { ...EXPORT_RESULT, filename: "chatgpt-bad‍name.md" } });
  mock.state.rejectFilename = /‍/;
  const handler = loadBackground(mock);

  const response = await startExport(handler, 12);

  assert.equal(response.ok, true);
  assert.equal(mock.state.downloadCalls.length, 2);
  assert.match(mock.state.downloadCalls[1].filename, /^chat-export-\d{8}T\d{6}Z\.md$/);
  assert.equal(mock.state.downloadCalls[1].url, mock.state.downloadCalls[0].url, "same blob is reused");
});
