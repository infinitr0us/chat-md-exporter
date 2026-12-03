const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const BACKGROUND_PATH = path.join(__dirname, "..", "src", "background.js");
const OFFSCREEN_PATH = path.join(__dirname, "..", "offscreen.js");

const EXPORT_RESULT = {
  content: "# Conversation",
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
    scanGate: null,
    downloadState: "complete",
    items: new Map(),
    searchCalls: [],
    searchError: null,
    searchGate: null,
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
            return [{ result: overrides.loaded || { core: true, html: true } }]; // already current in the tab
          }
          if (state.scanGate) await state.scanGate;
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
      onChanged: {
        addListener: (fn) => listeners.changed.push(fn),
        removeListener: (fn) => { listeners.changed = listeners.changed.filter((item) => item !== fn); },
      },
      onErased: {
        addListener: (fn) => listeners.erased.push(fn),
        removeListener: (fn) => { listeners.erased = listeners.erased.filter((item) => item !== fn); },
      },
      search: async ({ id }) => {
        state.searchCalls.push(id);
        assert.ok(listeners.changed.length > 1, "outcome listener must precede search");
        assert.ok(listeners.erased.length > 1, "erase listener must precede search");
        if (state.searchGate) await state.searchGate;
        if (state.searchError) throw new Error(state.searchError);
        return state.items.has(id) ? [{ ...state.items.get(id) }] : [];
      },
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
        state.items.set(id, { id, state: state.downloadState });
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
        // Real storage hands out copies, so concurrent read-modify-write cycles
        // can lose each other's updates; shared references would hide that.
        get: async (key) => (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {}),
        set: async (values) => {
          Object.assign(sessionData, structuredClone(values));
        },
      },
    },
  };
  function fireChanged(delta) {
    const item = state.items.get(delta.id);
    if (item) {
      if (delta.state) item.state = delta.state.current;
      if (delta.error) item.error = delta.error.current;
    }
    for (const listener of [...listeners.changed]) listener(delta);
  }
  function fireErased(id) {
    state.items.delete(id);
    for (const listener of [...listeners.erased]) listener(id);
  }
  return { chrome, listeners, sentMessages, sessionData, state, fireChanged, fireErased };
}

function loadBackground(mock) {
  mock.timers = new Map();
  let nextTimerId = 1;
  const sandbox = {
    chrome: mock.chrome, console, TextEncoder, URL,
    setTimeout: (callback, delay) => {
      const id = nextTimerId++;
      mock.timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout: (id) => mock.timers.delete(id),
    ...(mock.sandboxExtras || {}),
  };
  vm.createContext(sandbox);
  const source = fs.readFileSync(BACKGROUND_PATH, "utf8");
  new vm.Script(source, { filename: "background.js" }).runInContext(sandbox);
  return mock.listeners.message[0];
}

function startExport(handler, tabId, format) {
  return new Promise((resolve) => {
    const keepChannelOpen = handler({ kind: "start-export", tabId, ...(format ? { format } : {}) }, {}, resolve);
    assert.equal(keepChannelOpen, true, "handler must keep the response channel open");
  });
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("export flow works on the Chrome 116-149 surface (no offscreen.hasDocument)", async () => {
  const mock = createChromeMock();
  mock.state.downloadState = "in_progress";
  const handler = loadBackground(mock);

  const pending = startExport(handler, 7);
  await flushMicrotasks();

  assert.deepEqual(
    Object.keys(mock.sessionData.activeDownloads || {}),
    ["1"],
    "download bookkeeping is persisted for restart-safe cleanup",
  );
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  const response = await pending;

  assert.equal(response.ok, true);
  assert.equal(response.messageCount, 2);
  assert.equal(mock.state.createDocumentCalls, 1);
  assert.equal(mock.state.downloadCalls.length, 1);
  assert.match(mock.state.downloadCalls[0].url, /^blob:mock-/);
  assert.equal(response.outcome, "saved");
});

test("math sources are copied in the page's own world before the export, and a failure there does not fail it", async () => {
  const mock = createChromeMock();
  const calls = [];
  const original = mock.chrome.scripting.executeScript;
  mock.chrome.scripting.executeScript = async (details) => {
    calls.push(details.world === "MAIN" ? `MAIN:${details.files.join(",")}` : details.files ? `files:${details.files.join(",")}` : "func");
    if (details.world === "MAIN") throw new Error("Cannot access contents of the page");
    return original(details);
  };
  const handler = loadBackground(mock);

  const pending = startExport(handler, 9);
  await flushMicrotasks();
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  const response = await pending;

  assert.equal(response.ok, true);
  assert.deepEqual(calls, ["func", "files:src/content-script.js", "MAIN:src/page-math-sources.js", "func"]);
});

test("an HTML export injects its libraries once, asks the page for HTML and saves it as text/html", async () => {
  const exportResult = { ...EXPORT_RESULT, content: "<!doctype html><title>x</title>", filename: "chat.html" };
  const calls = [];
  for (const loaded of [{ core: true, html: false }, { core: true, html: true }]) {
    const mock = createChromeMock({ loaded, exportResult });
    const original = mock.chrome.scripting.executeScript;
    mock.chrome.scripting.executeScript = async (details) => {
      calls.push(details.files ? `files:${details.files.join(",")}` : details.args ? `func:${JSON.stringify(details.args)}` : "func");
      return original(details);
    };
    const handler = loadBackground(mock);
    const response = await startExport(handler, 11, "html");
    assert.equal(response.ok, true);
    const blob = mock.sentMessages.find((message) => message.kind === "create-blob-url");
    assert.equal(blob.content, exportResult.content);
    assert.equal(blob.mimeType, "text/html;charset=utf-8");
    calls.push("--");
  }
  const htmlFiles = "files:vendor/markdown-it/markdown-it.min.js,vendor/temml/temml.min.js,vendor/temml/temml-assets.js,src/html-export.js,src/visual-replay.js";
  const firstRun = calls.slice(0, calls.indexOf("--")).filter((call) => call.startsWith("files:") && !call.includes("page-math-sources"));
  assert.deepEqual(firstRun, [htmlFiles, "files:src/content-script.js"]);
  assert.ok(calls.includes('func:["html",""]'), "the page is asked for HTML");
  assert.ok(!calls.slice(calls.indexOf("--")).includes(htmlFiles), "a tab that has the libraries is not injected again");
});

test("a Markdown export never injects the HTML libraries and saves text/markdown", async () => {
  const mock = createChromeMock({ loaded: { core: true, html: false } });
  const files = [];
  const original = mock.chrome.scripting.executeScript;
  mock.chrome.scripting.executeScript = async (details) => {
    if (details.files) files.push(...details.files);
    return original(details);
  };
  const response = await startExport(loadBackground(mock), 12);
  assert.equal(response.ok, true);
  assert.ok(!files.some((file) => file.startsWith("vendor/") || file === "src/html-export.js"));
  assert.equal(mock.sentMessages.find((message) => message.kind === "create-blob-url").mimeType, "text/markdown;charset=utf-8");
});

test("an HTML export whose name Chrome rejects falls back to a .html name", async () => {
  const mock = createChromeMock({ exportResult: { ...EXPORT_RESULT, content: "<p>x</p>", filename: "bad.html" } });
  mock.state.rejectFilename = /^bad/;
  const response = await startExport(loadBackground(mock), 13, "html");
  assert.equal(response.ok, true);
  assert.match(mock.state.downloadCalls[1].filename, /^chat-export-\d{8}T\d{6}Z\.html$/);
});

// The conversation the content script pictures, and the tab's address for it.
const PAGE = "https://chatgpt.com/c/abc-123";
const PAGE_URL = `${PAGE}?model=x#part`;

test("a visual's picture is the tab's screenshot cropped to it, only during an export and while the tab is in view", async () => {
  const mock = createChromeMock();
  const drawn = [];
  const captures = [];
  let active = true;
  mock.chrome.tabs = {
    get: async (id) => ({ id, active, windowId: 7, url: PAGE_URL }),
    captureVisibleTab: async (windowId, options) => {
      captures.push([windowId, options.format]);
      return "data:image/png;base64,iVBORw0KGgo=";
    },
  };
  mock.sandboxExtras = {
    btoa: (binary) => Buffer.from(binary, "binary").toString("base64"),
    fetch: async (url) => ({ blob: async () => ({ url }) }),
    // A 2000 px wide screenshot of a 1000 px wide viewport: scale 2.
    createImageBitmap: async () => ({ width: 2000, height: 1600, close() {} }),
    OffscreenCanvas: class {
      constructor(width, height) { this.width = width; this.height = height; }
      getContext() { return { drawImage: (...args) => drawn.push(args.slice(1)) }; }
      async convertToBlob() { return { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }; }
    },
  };
  let release;
  mock.state.scanGate = new Promise((resolve) => { release = resolve; });
  const handler = loadBackground(mock);
  const ask = (tabId) => new Promise((resolve) => {
    handler({ kind: "capture-visual", rect: { left: 100, top: 50, width: 300, height: 200 }, viewport: { width: 1000, height: 800 }, page: PAGE }, { tab: { id: tabId } }, resolve);
  });

  assert.equal((await ask(31)).ok, false, "no export is running in that tab");
  const pending = startExport(handler, 31, "html");
  await flushMicrotasks();
  const picture = await ask(31);
  assert.equal(picture.ok, true);
  assert.equal(picture.dataUrl, `data:image/png;base64,${Buffer.from([1, 2, 3]).toString("base64")}`);
  assert.deepEqual(captures, [[7, "png"]]);
  assert.deepEqual(drawn[0], [200, 100, 600, 400, 0, 0, 600, 400], "the crop is in screenshot pixels");
  active = false;
  assert.equal((await ask(31)).ok, false, "a tab out of view is not pictured");
  release();
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  assert.equal((await pending).ok, true);
});

// Review 2026-12-02: the window's active tab can change between the check and
// the screenshot, and two exports' screenshots must not exceed Chrome's quota.
function pictureMock() {
  const mock = createChromeMock();
  const activated = [];
  mock.tabState = new Map();
  mock.captures = [];
  mock.chrome.tabs = {
    get: async (id) => ({ id, windowId: 7, active: true, url: PAGE_URL, ...(mock.tabState.get(id) || {}) }),
    captureVisibleTab: async (windowId) => {
      mock.captures.push(windowId);
      if (mock.duringCapture) mock.duringCapture();
      return "data:image/png;base64,iVBORw0KGgo=";
    },
    onActivated: {
      addListener: (fn) => activated.push(fn),
      removeListener: (fn) => activated.splice(activated.indexOf(fn), 1),
    },
  };
  mock.activate = () => activated.forEach((fn) => fn({ tabId: 99, windowId: 7 }));
  mock.activationListeners = activated;
  mock.sandboxExtras = {
    btoa: (binary) => Buffer.from(binary, "binary").toString("base64"),
    fetch: async (url) => ({ blob: async () => ({ url }) }),
    createImageBitmap: async () => ({ width: 1000, height: 800, close() {} }),
    OffscreenCanvas: class {
      constructor(width, height) { this.width = width; this.height = height; }
      getContext() { return { drawImage() {} }; }
      async convertToBlob() { return { arrayBuffer: async () => new Uint8Array([1]).buffer }; }
    },
  };
  return mock;
}

const askPicture = (handler, tabId, extra = {}) => new Promise((resolve) => {
  handler({ kind: "capture-visual", rect: { left: 0, top: 0, width: 100, height: 100 }, viewport: { width: 1000, height: 800 }, page: PAGE, ...extra }, { tab: { id: tabId } }, resolve);
});

test("a screenshot taken while the user switched tabs is thrown away", async () => {
  const mock = pictureMock();
  let release;
  mock.state.scanGate = new Promise((resolve) => { release = resolve; });
  const handler = loadBackground(mock);
  const pending = startExport(handler, 41, "html");
  await flushMicrotasks();
  assert.equal(mock.activationListeners.length, 1, "tab switches are watched while an export runs");
  mock.duringCapture = () => mock.activate();
  const picture = await askPicture(handler, 41);
  assert.equal(picture.ok, false);
  assert.match(picture.reason, /changed/);
  assert.equal(mock.captures.length, 1);
  release();
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  assert.equal((await pending).ok, true);
  assert.equal(mock.activationListeners.length, 0, "and no longer once it ends");
});

test("screenshots from two exports take turns at least 600 ms apart", async () => {
  const mock = pictureMock();
  let release;
  mock.state.scanGate = new Promise((resolve) => { release = resolve; });
  const handler = loadBackground(mock);
  const first = startExport(handler, 51, "html");
  const second = startExport(handler, 52, "html");
  await flushMicrotasks();
  const pictures = [askPicture(handler, 51), askPicture(handler, 52)];
  for (let round = 0; round < 20 && mock.captures.length < 1; round += 1) await flushMicrotasks();
  assert.equal(mock.captures.length, 1, "the second waits for the first");
  for (let round = 0; round < 20 && mock.timers.size === 0; round += 1) await flushMicrotasks();
  const waits = [...mock.timers.values()].map((timer) => timer.delay);
  assert.ok(waits.some((delay) => delay > 500 && delay <= 600), `waits: ${waits.join(", ")}`);
  for (const [id, timer] of [...mock.timers]) {
    if (timer.delay > 500 && timer.delay <= 600) {
      mock.timers.delete(id);
      timer.callback();
    }
  }
  const results = await Promise.all(pictures);
  assert.deepEqual(results.map((result) => result.ok), [true, true]);
  assert.equal(mock.captures.length, 2);
  release();
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  mock.fireChanged({ id: 2, state: { current: "complete" } });
  await Promise.all([first, second]);
});

test("only the page of a tab running an HTML export gets screenshots, and only of an area inside them", async () => {
  const mock = pictureMock();
  let release;
  mock.state.scanGate = new Promise((resolve) => { release = resolve; });
  const handler = loadBackground(mock);
  const ask = (tabId, extra = {}) => new Promise((resolve) => {
    handler({ kind: "capture-visual", rect: { left: 0, top: 0, width: 100, height: 100 }, viewport: { width: 1000, height: 800 }, page: PAGE, ...extra }, { tab: { id: tabId }, frameId: extra.frameId ?? 0 }, resolve);
  });
  // Fires the worker's 600 ms spacing timers (the mock never runs timers itself).
  const settle = async (promise) => {
    let done = false;
    let value;
    promise.then((result) => { done = true; value = result; });
    for (let round = 0; round < 50 && !done; round += 1) {
      await flushMicrotasks();
      for (const [id, timer] of [...mock.timers]) {
        if (timer.delay <= 600) {
          mock.timers.delete(id);
          timer.callback();
        }
      }
    }
    assert.ok(done, "the request settled");
    return value;
  };
  const markdown = startExport(handler, 61);
  const html = startExport(handler, 62, "html");
  await flushMicrotasks();
  assert.equal((await settle(ask(61))).ok, false, "a Markdown export takes no screenshots");
  assert.equal((await settle(ask(62, { frameId: 3 }))).ok, false, "a frame inside the page cannot ask");
  const outside = await settle(ask(62, { rect: { left: 1200, top: 0, width: 100, height: 100 } }));
  assert.equal(outside.ok, false, "an area right of the screenshot is not cropped to a sliver");
  assert.equal((await settle(ask(62))).ok, true);
  release();
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  mock.fireChanged({ id: 2, state: { current: "complete" } });
  await Promise.all([markdown, html]);
});

test("a large PNG stays when WebP encoding fails, and a tab switch in another window does not cancel a picture", async () => {
  const mock = pictureMock();
  mock.sandboxExtras.OffscreenCanvas = class {
    constructor(width, height) { this.width = width; this.height = height; }
    getContext() { return { drawImage() {} }; }
    async convertToBlob({ type }) {
      if (type === "image/webp") throw new Error("no WebP encoder");
      return { type, size: 2 * 1024 * 1024, arrayBuffer: async () => new Uint8Array([7]).buffer };
    }
  };
  let release;
  mock.state.scanGate = new Promise((resolve) => { release = resolve; });
  const handler = loadBackground(mock);
  const pending = startExport(handler, 71, "html");
  await flushMicrotasks();
  // A tab is activated in window 8 while window 7 is pictured.
  mock.duringCapture = () => mock.activationListeners.forEach((fn) => fn({ tabId: 5, windowId: 8 }));
  const picture = await askPicture(handler, 71);
  assert.equal(picture.ok, true, picture.reason);
  assert.equal(picture.dataUrl, `data:image/png;base64,${Buffer.from([7]).toString("base64")}`);
  release();
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  await pending;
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
  mock.state.scanGate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const handler = loadBackground(mock);

  const first = startExport(handler, 5);
  await flushMicrotasks();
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
  listener({ kind: "create-blob-url", content: "# x" }, {}, (r) => { response = r; });
  assert.equal(response.url, "blob:offscreen-mock");

  listener({ kind: "revoke-blob-url", url: "blob:offscreen-mock" }, {}, (r) => { response = r; });
  assert.deepEqual(revoked, ["blob:offscreen-mock"]);
  assert.equal(closeCalls, 1, "document closes itself once no URLs remain");

  // A duplicate revoke is a no-op (no double close).
  listener({ kind: "revoke-blob-url", url: "blob:offscreen-mock" }, {}, () => {});
  assert.equal(closeCalls, 1);

  // A URL the worker never revokes expires on its own timer instead of leaking.
  listener({ kind: "create-blob-url", content: "# y" }, {}, () => {});
  assert.equal(timers.size, 1, "expiry timer armed");
  for (const fire of timers.values()) {
    fire();
  }
  assert.equal(revoked.length, 2, "orphaned URL expired");
  assert.equal(closeCalls, 2);
});

test("the filename listener is registered only while one of our downloads is pending", async () => {
  const mock = createChromeMock();
  mock.state.downloadState = "in_progress";
  const handler = loadBackground(mock);
  assert.equal(mock.listeners.determiningFilename.length, 0, "idle worker must not join filename arbitration");

  const pending = startExport(handler, 11);
  await flushMicrotasks();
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

  mock.fireChanged({ id: 1, state: { current: "complete" } });
  const response = await pending;
  assert.equal(response.ok, true);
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

function assertOutcomeListenersRemoved(mock) {
  assert.equal(mock.listeners.changed.length, 1, "only the permanent cleanup listener remains");
  assert.equal(mock.listeners.erased.length, 1, "only the permanent erase listener remains");
  assert.equal(mock.timers.size, 0);
}

async function assertDownloadCleaned(mock) {
  await flushMicrotasks();
  assertOutcomeListenersRemoved(mock);
  assert.equal(mock.listeners.determiningFilename.length, 0);
  assert.deepEqual(Object.keys(mock.sessionData.activeDownloads || {}), []);
  const revokes = mock.sentMessages.filter((message) => message.kind === "revoke-blob-url");
  assert.equal(revokes.length, 1, "the blob is revoked once");
  assert.equal(revokes[0].url, mock.state.downloadCalls[0].url);
}

test("an already complete Save As off download is saved and cleaned after search", async () => {
  const mock = createChromeMock();
  const response = await startExport(loadBackground(mock), 20);
  assert.equal(response.ok, true);
  assert.equal(response.outcome, "saved");
  assert.equal(response.byteLength, Buffer.byteLength(EXPORT_RESULT.content));
  assert.equal(mock.state.downloadCalls[0].saveAs, false);
  assert.deepEqual(mock.state.searchCalls, [1]);
  await assertDownloadCleaned(mock);
});

for (const scenario of [
  { name: "later completion", state: "complete", outcome: "saved" },
  { name: "user cancellation", state: "interrupted", error: "USER_CANCELED", outcome: "cancelled" },
  { name: "cancellation reason from search", state: "interrupted", error: "USER_CANCELED", lookup: true, outcome: "cancelled" },
  { name: "network interruption", state: "interrupted", error: "NETWORK_FAILED", outcome: "failed" },
  { name: "failure reason from search", state: "interrupted", error: "FILE_ACCESS_DENIED", lookup: true, outcome: "failed" },
  { name: "erase cancellation", erased: true, outcome: "cancelled" },
]) {
  test(`download outcome handles ${scenario.name} and removes its listeners`, async () => {
    const mock = createChromeMock({ exportResult: { ...EXPORT_RESULT, saveAs: true, warnings: ["Partial capture"] } });
    mock.state.downloadState = "in_progress";
    let responded = false;
    const pending = startExport(loadBackground(mock), 21).then((response) => { responded = true; return response; });
    await flushMicrotasks();
    assert.equal(responded, false, "starting a download is not success");
    mock.fireChanged({ id: 999, state: { current: "complete" } });
    mock.fireErased(999);
    await flushMicrotasks();
    assert.equal(responded, false, "other downloads cannot settle this export");
    if (scenario.erased) {
      mock.fireErased(1);
    } else {
      if (scenario.lookup) mock.state.items.get(1).error = scenario.error;
      mock.fireChanged({
        id: 1,
        state: { current: scenario.state },
        ...(scenario.error && !scenario.lookup ? { error: { current: scenario.error } } : {}),
      });
    }
    const response = await pending;
    assert.equal(response.ok, true);
    assert.equal(response.outcome, scenario.outcome);
    assert.equal(response.messageCount, 2);
    assert.equal(response.warnings[0], "Partial capture");
    assert.equal(response.reason, scenario.outcome === "failed" ? scenario.error : undefined);
    assert.equal(mock.state.searchCalls.length, scenario.lookup ? 2 : 1);
    await assertDownloadCleaned(mock);
  });
}

test("download timeout reports pending, preserves cleanup, and removes outcome listeners", async () => {
  const mock = createChromeMock();
  mock.state.downloadState = "in_progress";
  const pending = startExport(loadBackground(mock), 22);
  await flushMicrotasks();
  const [timer] = mock.timers.values();
  assert.equal(timer.delay, 4 * 60 * 1000);
  timer.callback();
  const response = await pending;
  assert.equal(response.ok, true);
  assert.equal(response.outcome, "pending");
  assertOutcomeListenersRemoved(mock);
  assert.equal(mock.listeners.determiningFilename.length, 1);
  assert.equal(Object.keys(mock.sessionData.activeDownloads).length, 1);
  assert.equal(mock.sentMessages.some((message) => message.kind === "revoke-blob-url"), false);
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  await assertDownloadCleaned(mock);
});

test("the tab guard is released while the first download still awaits a decision", async () => {
  const mock = createChromeMock();
  mock.state.downloadState = "in_progress";
  const handler = loadBackground(mock);
  const first = startExport(handler, 23);
  await flushMicrotasks();
  const second = startExport(handler, 23);
  await flushMicrotasks();
  assert.equal(mock.state.downloadCalls.length, 2);
  mock.fireErased(1);
  mock.fireChanged({ id: 2, state: { current: "complete" } });
  assert.equal((await first).outcome, "cancelled");
  assert.equal((await second).outcome, "saved");
  await flushMicrotasks();
  assertOutcomeListenersRemoved(mock);
  assert.deepEqual(Object.keys(mock.sessionData.activeDownloads), [], "neither download leaves bookkeeping behind");
  const revoked = mock.sentMessages.filter((message) => message.kind === "revoke-blob-url").map((message) => message.url);
  assert.deepEqual(revoked.sort(), mock.state.downloadCalls.map((call) => call.url).sort(), "each blob is revoked once");
});

test("a download that completes and is erased during bookkeeping is still reported saved", async () => {
  const mock = createChromeMock();
  mock.state.downloadState = "in_progress";
  let releaseWrite;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  const write = mock.chrome.storage.session.set;
  let gated = true;
  mock.chrome.storage.session.set = async (values) => {
    if (gated) {
      gated = false;
      await writeGate;
    }
    return write(values);
  };
  const pending = startExport(loadBackground(mock), 27);
  await flushMicrotasks();
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  mock.fireErased(1);
  releaseWrite();
  assert.equal((await pending).outcome, "saved");
  await assertDownloadCleaned(mock);
});

test("an interruption whose item is already gone counts as cancelled", async () => {
  const mock = createChromeMock();
  mock.state.downloadState = "in_progress";
  const pending = startExport(loadBackground(mock), 28);
  await flushMicrotasks();
  // Chrome may drop the item together with the interruption, before its reason is read.
  mock.state.items.delete(1);
  mock.fireChanged({ id: 1, state: { current: "interrupted" } });
  const response = await pending;
  assert.equal(response.outcome, "cancelled");
  assert.equal(response.reason, undefined);
  await assertDownloadCleaned(mock);
});

test("only a Save As download tells the popup it is waiting for the dialog", async () => {
  for (const saveAs of [true, false]) {
    const mock = createChromeMock({ exportResult: { ...EXPORT_RESULT, saveAs } });
    mock.state.downloadState = "in_progress";
    const pending = startExport(loadBackground(mock), 29);
    await flushMicrotasks();
    const saving = mock.sentMessages.filter((message) => message.kind === "export-progress" && message.info.phase === "saving");
    assert.equal(saving.length, saveAs ? 1 : 0);
    mock.fireChanged({ id: 1, state: { current: "complete" } });
    assert.equal((await pending).outcome, "saved");
  }
});

test("an erase after an interruption cannot overwrite its reason lookup", async () => {
  const mock = createChromeMock();
  mock.state.downloadState = "in_progress";
  const pending = startExport(loadBackground(mock), 24);
  await flushMicrotasks();
  mock.state.items.get(1).error = "FILE_FAILED";
  mock.fireChanged({ id: 1, state: { current: "interrupted" } });
  mock.fireErased(1);
  assert.equal((await pending).reason, "FILE_FAILED");
  assertOutcomeListenersRemoved(mock);
});

test("an item erased before the initial search is cancelled and cleaned", async () => {
  const mock = createChromeMock();
  let releaseSearch;
  mock.state.searchGate = new Promise((resolve) => { releaseSearch = resolve; });
  const pending = startExport(loadBackground(mock), 25);
  await flushMicrotasks();
  mock.state.items.delete(1);
  releaseSearch();
  assert.equal((await pending).outcome, "cancelled");
  await assertDownloadCleaned(mock);
});

test("a failed initial search keeps listening for completion", async () => {
  const mock = createChromeMock();
  mock.state.searchError = "Download lookup unavailable";
  const pending = startExport(loadBackground(mock), 26);
  await flushMicrotasks();
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  assert.equal((await pending).outcome, "saved");
  await assertDownloadCleaned(mock);
});

// Step 3b (2026-12): the interactive versions of visuals. The worker reads a
// Gemini app's file and fetches libraries only for the page of a tab whose
// HTML export is running.
function replayMock() {
  const mock = createChromeMock();
  mock.mainWorldCalls = [];
  const original = mock.chrome.scripting.executeScript;
  mock.chrome.scripting.executeScript = async (details) => {
    if (details.world === "MAIN" && details.func) {
      mock.mainWorldCalls.push(details);
      return [{ result: mock.canvasFile === undefined ? { code: "<!doctype html><p>app</p>", language: "html" } : mock.canvasFile }];
    }
    return original(details);
  };
  mock.fetches = [];
  mock.responses = new Map();
  mock.sandboxExtras = {
    URL,
    AbortController,
    TextDecoder,
    btoa: (binary) => Buffer.from(binary, "binary").toString("base64"),
    fetch: async (url, init) => {
      mock.fetches.push({ url, init });
      const entry = mock.responses.get(url) || { status: 404 };
      const status = entry.status || 200;
      const bytes = entry.bytes ? new Uint8Array(entry.bytes) : new TextEncoder().encode(entry.text || "");
      return {
        ok: status >= 200 && status < 300,
        status,
        url: entry.finalUrl || url,
        headers: { get: (name) => (name.toLowerCase() === "content-length" && entry.length != null ? String(entry.length) : null) },
        // A streamed body, in two chunks, unless the entry has none.
        body: entry.noStream ? null : {
          getReader: () => {
            const chunks = [bytes.subarray(0, Math.ceil(bytes.length / 2)), bytes.subarray(Math.ceil(bytes.length / 2))];
            return {
              read: async () => (chunks.length > 0 ? { done: false, value: chunks.shift() } : { done: true, value: undefined }),
              cancel: async () => { mock.cancelled = (mock.cancelled || 0) + 1; },
            };
          },
        },
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
      };
    },
  };
  return mock;
}

// Answers come from the worker's own realm: compared as plain data.
const ask = (handler, message, sender) => new Promise((resolve) => {
  assert.equal(handler(message, sender, (value) => resolve(JSON.parse(JSON.stringify(value)))), true, "the response channel stays open");
});

async function withRunningExport(format, body) {
  const mock = replayMock();
  let release;
  mock.state.scanGate = new Promise((resolve) => { release = resolve; });
  const handler = loadBackground(mock);
  const pending = startExport(handler, 61, format);
  await flushMicrotasks();
  await body(mock, handler);
  release();
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  assert.equal((await pending).ok, true);
  return { mock, handler };
}

test("a Gemini app's file is read in the page's context, only during that tab's HTML export", async () => {
  const gemini = { tab: { id: 61 }, frameId: 0, url: "https://gemini.google.com/app/0000000000000001" };
  const { mock, handler } = await withRunningExport("html", async (running, handlerNow) => {
    const read = await ask(handlerNow, { kind: "read-canvas-code", key: "v3-0" }, gemini);
    assert.deepEqual(read, { ok: true, code: "<!doctype html><p>app</p>", language: "html" });
    const [call] = running.mainWorldCalls;
    assert.deepEqual(JSON.parse(JSON.stringify(call.target)), { tabId: 61, frameIds: [0] });
    assert.deepEqual(JSON.parse(JSON.stringify(call.args)), ["data-chat-exporter-visual", "v3-0", 2 * 1024 * 1024, null]);
    await ask(handlerNow, { kind: "read-canvas-code", key: "v3-0", title: "Planner" }, gemini);
    assert.equal(JSON.parse(JSON.stringify(running.mainWorldCalls[1].args))[3], "Planner", "the page checks the visual is still the one pictured");
    for (const [message, sender] of [
      [{ kind: "read-canvas-code", key: "v3-0\"] , *" }, gemini],
      [{ kind: "read-canvas-code", key: "v3-0" }, { ...gemini, url: "https://claude.ai/chat/x" }],
      [{ kind: "read-canvas-code", key: "v3-0" }, { ...gemini, url: "http://gemini.google.com/app/1" }],
      [{ kind: "read-canvas-code", key: "v3-0" }, { ...gemini, frameId: 4 }],
      [{ kind: "read-canvas-code", key: "v3-0" }, { ...gemini, tab: { id: 62 } }],
    ]) {
      assert.equal((await ask(handlerNow, message, sender)).ok, false, JSON.stringify([message, sender]));
    }
    running.canvasFile = { code: "   ", language: "html" };
    assert.equal((await ask(handlerNow, { kind: "read-canvas-code", key: "v3-0" }, gemini)).ok, false, "an empty editor is no file");
    running.canvasFile = null;
    assert.equal((await ask(handlerNow, { kind: "read-canvas-code", key: "v3-0" }, gemini)).ok, false, "the page refused (oversize or no editor)");
  });
  assert.equal(mock.mainWorldCalls.length, 4);
  // After the export, and during a Markdown export, nothing is read.
  assert.equal((await ask(handler, { kind: "read-canvas-code", key: "v3-0" }, gemini)).ok, false);
  await withRunningExport("markdown", async (running, handlerNow) => {
    assert.equal((await ask(handlerNow, { kind: "read-canvas-code", key: "v3-0" }, gemini)).ok, false);
    assert.equal(running.mainWorldCalls.length, 0);
  });
});

test("the page-side Monaco read refuses an oversize file and reports the editor's language", () => {
  const source = fs.readFileSync(BACKGROUND_PATH, "utf8");
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(`${/function canvasCodeInPage[\s\S]*?\n}\n/.exec(source)[0]}; this.read = canvasCodeInPage;`, sandbox);
  const chip = { contains: (node) => node === "inside", querySelector: (selector) => (selector === ".title" ? { textContent: "Orbit planner" } : null) };
  const editor = (value, language, node = "inside") => ({
    getContainerDomNode: () => node,
    getModel: () => ({ getValue: () => value, getValueLength: () => value.length, getLanguageId: () => language }),
  });
  let title = null;
  const run = (editors) => {
    sandbox.document = { querySelector: () => chip };
    sandbox.window = { monaco: { editor: { getEditors: () => editors } } };
    return JSON.parse(JSON.stringify(sandbox.read("data-x", "v1-0", 10, title)));
  };
  assert.deepEqual(run([editor("<p>other</p>", "html", "outside"), editor("<p>x</p>", "html")]), { code: "<p>x</p>", language: "html" });
  assert.equal(run([editor("x".repeat(11), "html")]), null);
  assert.deepEqual(run([editor("import x", "javascript")]), { code: "import x", language: "javascript" });
  // Another app in the chip by now: nothing is read.
  title = "orbit_planner";
  assert.deepEqual(run([editor("<p>x</p>", "html")]), { code: "<p>x</p>", language: "html" });
  title = "Another app";
  assert.equal(run([editor("<p>x</p>", "html")]), null);
});

test("libraries for the offline option come only from library CDNs, without cookies, with a byte cap", async () => {
  const page = { tab: { id: 61 }, frameId: 0, url: "https://claude.ai/chat/x" };
  await withRunningExport("html", async (mock, handler) => {
    const lib = "https://cdnjs.cloudflare.com/ajax/libs/x/1/x.min.js";
    mock.responses.set(lib, { text: "window.lib = 1;" });
    mock.responses.set("https://cdn.jsdelivr.net/npm/f@1/a.woff2", { bytes: [1, 2, 3] });
    mock.responses.set("https://unpkg.com/big.js", { text: "x", length: 7 * 1024 * 1024 });
    // No length header, a streamed body over the cap.
    mock.responses.set("https://unpkg.com/stream.js", { bytes: new Array(6 * 1024 * 1024 + 10).fill(65) });
    mock.responses.set("https://unpkg.com/pkg/style.css", { text: "a{}", finalUrl: "https://unpkg.com/pkg@1.2.3/dist/style.css" });
    mock.responses.set("https://unpkg.com/away.js", { text: "x", finalUrl: "https://tracker.example/x.js" });
    mock.responses.set("https://unpkg.com/down.js", { text: "x", finalUrl: "http://unpkg.com/down.js" });
    assert.deepEqual(await ask(handler, { kind: "replay-fetch", url: lib, as: "text" }, page), { ok: true, text: "window.lib = 1;", url: lib });
    assert.equal(mock.fetches[0].init.credentials, "omit");
    assert.equal(mock.fetches[0].init.referrerPolicy, "no-referrer");
    assert.deepEqual(await ask(handler, { kind: "replay-fetch", url: "https://cdn.jsdelivr.net/npm/f@1/a.woff2", as: "dataUrl" }, page),
      { ok: true, dataUrl: "data:font/woff2;base64,AQID", url: "https://cdn.jsdelivr.net/npm/f@1/a.woff2" });
    // A stylesheet that was redirected says where it came from.
    assert.equal((await ask(handler, { kind: "replay-fetch", url: "https://unpkg.com/pkg/style.css", as: "text" }, page)).url, "https://unpkg.com/pkg@1.2.3/dist/style.css");
    const before = mock.fetches.length;
    const refused = [
      { kind: "replay-fetch", url: "http://cdnjs.cloudflare.com/x.js", as: "text" },
      { kind: "replay-fetch", url: "https://tracker.example/x.js", as: "text" },
      { kind: "replay-fetch", url: lib, as: "dataUrl" },
      { kind: "replay-fetch", url: "not a url", as: "text" },
    ];
    for (const message of refused) {
      assert.equal((await ask(handler, message, page)).ok, false, message.url);
    }
    assert.equal(mock.fetches.length, before, "addresses off the list, and a non-font as a font, are never fetched");
    for (const url of ["https://unpkg.com/big.js", "https://unpkg.com/stream.js", "https://unpkg.com/away.js", "https://unpkg.com/down.js", "https://unpkg.com/missing.js"]) {
      assert.equal((await ask(handler, { kind: "replay-fetch", url, as: "text" }, page)).ok, false, url);
    }
    assert.equal(mock.cancelled, 1, "the oversize stream stopped early");
    assert.equal((await ask(handler, { kind: "replay-fetch", url: lib, as: "text" }, { ...page, frameId: 2 })).ok, false);
  });
});

// Codex review 2026-12-03: a request that waited in the queue while the tab
// opened another conversation must not picture that one.
test("a screenshot is taken only while the tab still shows the page that asked for it", async () => {
  const mock = pictureMock();
  let release;
  mock.state.scanGate = new Promise((resolve) => { release = resolve; });
  const handler = loadBackground(mock);
  // Fires the worker's 600 ms spacing timers (the mock never runs timers
  // itself), after `beforeTimers` when given: the tab changes while it waits.
  const settle = async (promise, beforeTimers) => {
    let done = false;
    let value;
    promise.then((result) => { done = true; value = result; });
    for (let round = 0; round < 50 && !done; round += 1) {
      await flushMicrotasks();
      if (mock.timers.size > 0 && beforeTimers) {
        beforeTimers();
        beforeTimers = null;
      }
      for (const [id, timer] of [...mock.timers]) {
        if (timer.delay <= 600) {
          mock.timers.delete(id);
          timer.callback();
        }
      }
    }
    assert.ok(done, "the request settled");
    return value;
  };
  const other = "https://chatgpt.com/c/other-456";
  const pending = startExport(handler, 71, "html");
  await flushMicrotasks();
  assert.equal((await settle(askPicture(handler, 71))).ok, true, "the same page, with another query and fragment");
  assert.equal(mock.captures.length, 1);
  const queued = await settle(askPicture(handler, 71), () => mock.tabState.set(71, { url: other }));
  assert.equal(queued.ok, false, "the tab opened another conversation while the request waited its turn");
  assert.equal(mock.captures.length, 1, "and nothing was pictured");
  assert.equal((await settle(askPicture(handler, 71))).ok, false, "another conversation in the tab");
  mock.tabState.set(71, { url: undefined });
  assert.equal((await settle(askPicture(handler, 71))).ok, false, "no access to the tab's address");
  assert.equal((await settle(askPicture(handler, 71, { page: "" }))).ok, false, "an empty page and no address");
  mock.tabState.delete(71);
  assert.equal((await settle(askPicture(handler, 71, { page: undefined }))).ok, false, "a request that names no page");
  assert.equal(mock.captures.length, 1);
  mock.duringCapture = () => mock.tabState.set(71, { url: other });
  const during = await settle(askPicture(handler, 71));
  assert.equal(during.ok, false, "the tab opened another conversation while it was pictured");
  assert.equal(mock.captures.length, 2);
  release();
  mock.fireChanged({ id: 1, state: { current: "complete" } });
  assert.equal((await pending).ok, true);
});

// Codex review 2026-12-03: the popup's page reaches the page, and the page's
// own reason for failing reaches the popup (Chrome may return no result for a
// rejected promise, so the injected function returns it as data).
test("the export is told the popup's page, and the page's own failure reaches the popup", async () => {
  const mock = createChromeMock();
  const asked = [];
  const original = mock.chrome.scripting.executeScript;
  mock.chrome.scripting.executeScript = async (details) => {
    if (!details.func || details.func.toString().includes("__version")) return original(details);
    asked.push(details.args);
    const window = {
      ChatMarkdownExporterContent: {
        exportCurrentConversation: async (request) => {
          throw new Error(`Another conversation was opened (${request.expectedPage}).`);
        },
      },
    };
    const run = new Function("window", "args", `return (${details.func.toString()})(...args);`);
    return [{ result: await run(window, details.args) }];
  };
  const handler = loadBackground(mock);
  const response = await new Promise((resolve) => {
    handler({ kind: "start-export", tabId: 81, format: "html", page: "https://chatgpt.com/c/abc" }, {}, resolve);
  });
  assert.equal(JSON.stringify(asked), JSON.stringify([["html", "https://chatgpt.com/c/abc"]]));
  assert.equal(response.ok, false);
  assert.equal(response.error, "Another conversation was opened (https://chatgpt.com/c/abc).");
});
