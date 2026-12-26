const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const exporter = require("../src/exporter-core.js");
const siteContent = require("../src/site-content.js");
const replay = require("../src/visual-replay.js");
const htmlExport = require("../src/html-export.js");
const { DEFAULTS } = require("../src/options-defaults.js");
const { JSDOM } = require("./dom-helpers.js");
const { libraries } = require("./html-helpers.js");

const CONTENT_SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "content-script.js"), "utf8");
const ID_A = "00000000-0000-4000-8000-0000000000a1";
const ID_B = "00000000-0000-4000-8000-0000000000b2";
const ORG_ID = "00000000-0000-4000-8000-0000000000c3";
const MB = 1024 * 1024;

function makeHeaders(entries = {}) {
  const lowered = new Map(Object.entries(entries).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    get(name) {
      const key = String(name || "").toLowerCase();
      return lowered.has(key) ? lowered.get(key) : null;
    },
  };
}

function makeStreamBody(chunks, state = {}) {
  state.reads = 0;
  state.cancelled = false;
  state.released = false;
  let index = 0;
  return {
    cancel: async () => {
      state.cancelled = true;
    },
    getReader() {
      return {
        read: async () => {
          state.reads += 1;
          if (index >= chunks.length) {
            return { done: true, value: undefined };
          }
          const next = chunks[index];
          index += 1;
          if (typeof next === "function") {
            return { done: false, value: next() };
          }
          return { done: false, value: next };
        },
        cancel: async () => {
          state.cancelled = true;
        },
        releaseLock: () => {
          state.released = true;
        },
      };
    },
  };
}

function chatGptConversationData(messageId, markdown) {
  return {
    current_node: messageId,
    mapping: {
      u1: { id: "u1", parent: null, message: { id: "u1", author: { role: "user" }, content: { parts: ["hi"] } } },
      [messageId]: {
        id: messageId,
        parent: "u1",
        message: { id: messageId, author: { role: "assistant" }, content: { parts: [markdown] } },
      },
    },
  };
}

function loadEnv(t, {
  url = `https://chatgpt.com/c/${ID_A}`,
  html = `<title>Test</title><main><article data-message-author-role="assistant" data-message-id="m1"><div class="markdown"><p>Hello</p></div></article></main>`,
  options = {},
  fetchImpl = null,
  coreOverrides = {},
  includeSiteContent = true,
  includeReplay = false,
  htmlRenderer = null,
  worker = null,
  snapshots = [],
  pictures = {},
} = {}) {
  const dom = new JSDOM(html, { url, runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const { window } = dom;
  const fetches = [];
  const messages = [];
  let extractedSupplements;

  window.fetch = async (input, init = {}) => {
    const address = String(input);
    fetches.push({ address, init });
    if (fetchImpl) {
      return fetchImpl(address, init, window);
    }
    return { ok: false, status: 404, headers: makeHeaders() };
  };
  window.ChatMarkdownExporterOptions = { loadOptions: async () => ({ ...DEFAULTS, ...options }) };
  window.chrome = {
    runtime: {
      getManifest: () => ({ version: "9.9.9" }),
      sendMessage: async (message) => {
        messages.push(message);
        return worker ? worker(message, window) : undefined;
      },
    },
  };
  if (includeSiteContent) {
    window.ChatMarkdownExporterSiteContent = siteContent;
  }
  if (includeReplay) {
    window.ChatMarkdownExporterReplay = replay;
  }
  window.ChatMarkdownExporterHtml = htmlRenderer || {
    ...htmlExport,
    serializeHtml: (conversation, serializeOptions) => htmlExport.serializeHtml(conversation, { ...libraries(), ...serializeOptions }),
  };

  const baseCore = {
    ...exporter,
    collectVirtualizedConversation: async () => ({ snapshots, stats: {}, pictures }),
    extractConversation: (document, extractionOptions) => {
      extractedSupplements = extractionOptions.supplements;
      return exporter.extractConversation(document, extractionOptions);
    },
  };
  const core = { ...baseCore, ...coreOverrides };
  if (Object.prototype.hasOwnProperty.call(coreOverrides, "hasContentCards") && coreOverrides.hasContentCards === undefined) {
    delete core.hasContentCards;
  }
  window.ChatMarkdownExporter = core;

  window.eval(CONTENT_SOURCE);
  return {
    window,
    fetches,
    messages,
    getSupplements: () => extractedSupplements,
    run: (req) => window.ChatMarkdownExporterContent.exportCurrentConversation(req),
  };
}

// ------------------------------------------------------------ Finding 1

test("Finding 1: navigating away during ChatGPT session fetch and back before finish never fetches or uses the other chat", async (t) => {
  let returnedToStart = false;
  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => true },
    fetchImpl: async (address, _init, window) => {
      if (address === "/api/auth/session") {
        // User opens conversation B while session request is pending.
        window.history.pushState({}, "", `/c/${ID_B}`);
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => ({ accessToken: "tok-1" }) };
      }
      if (address.startsWith("/backend-api/conversation/")) {
        // User navigates back to A before conversation JSON arrives.
        window.history.pushState({}, "", `/c/${ID_A}`);
        returnedToStart = true;
        return {
          ok: true,
          status: 200,
          headers: makeHeaders(),
          json: async () => chatGptConversationData("m1", "[b](sandbox:/mnt/data/from-b.txt)"),
        };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });

  await assert.rejects(env.run({ format: "markdown" }), /Another conversation was opened in this tab/);
  assert.ok(!env.fetches.some((entry) => entry.address.includes(ID_B)), `unexpected fetch for B: ${JSON.stringify(env.fetches.map((f) => f.address))}`);
  assert.equal(returnedToStart, false, "conversation request is not even sent after mid-way navigation");
});

test("Finding 1: ChatGPT conversation request keeps original id captured at start and popstate round-trip fails the export", async (t) => {
  // Subcase A: popstate away and back during session fetch latches navigation failure.
  const envPop = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => true },
    fetchImpl: async (address, _init, window) => {
      if (address === "/api/auth/session") {
        window.history.pushState({}, "", `/c/${ID_B}`);
        window.dispatchEvent(new window.PopStateEvent("popstate"));
        window.history.pushState({}, "", `/c/${ID_A}`);
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => ({ accessToken: "tok-1" }) };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });
  await assert.rejects(envPop.run({ format: "markdown" }), /Another conversation was opened in this tab/);
  assert.deepEqual(envPop.fetches.map((f) => f.address), ["/api/auth/session"]);

  // Subcase B: navigating away and back before session resolves still uses the captured original id.
  const envId = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => true },
    fetchImpl: async (address, _init, window) => {
      if (address === "/api/auth/session") {
        window.history.pushState({}, "", `/c/${ID_B}`);
        window.history.pushState({}, "", `/c/${ID_A}`);
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => ({ accessToken: "tok-1" }) };
      }
      if (address === `/backend-api/conversation/${ID_A}`) {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders(),
          json: async () => chatGptConversationData("m1", "[notes](sandbox:/mnt/data/notes.txt)"),
        };
      }
      if (address.startsWith(`/backend-api/conversation/${ID_A}/interpreter/download?`)) {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders(),
          json: async () => ({ download_url: "/files/notes.txt", mime_type: "text/plain", file_size_bytes: 5 }),
        };
      }
      if (address === "https://chatgpt.com/files/notes.txt") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "text/plain" }),
          body: makeStreamBody([new TextEncoder().encode("hello")]),
        };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });
  await envId.run({ format: "markdown" });
  assert.ok(envId.fetches.some((f) => f.address === `/backend-api/conversation/${ID_A}`));
  assert.ok(envId.fetches.some((f) => f.address.startsWith(`/backend-api/conversation/${ID_A}/interpreter/download?`)));
  assert.ok(!envId.fetches.some((f) => f.address.includes(ID_B)));
});

test("Finding 1: navigating away during Claude organizations fetch and back never requests the other conversation", async (t) => {
  const env = loadEnv(t, {
    url: `https://claude.ai/chat/${ID_A}`,
    html: `<title>Claude</title><div data-testid="file-card-block"></div>`,
    coreOverrides: { hasContentCards: () => true },
    fetchImpl: async (address, _init, window) => {
      if (address === "/api/organizations") {
        window.history.pushState({}, "", `/chat/${ID_B}`);
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => [{ uuid: ORG_ID }] };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });
  await assert.rejects(env.run({ format: "markdown" }), /Another conversation was opened in this tab/);
  assert.deepEqual(env.fetches.map((f) => f.address), ["/api/organizations"]);
});

// ------------------------------------------------------------ Finding 2

test("Finding 2: protocol-relative and foreign ChatGPT download_url are not fetched; same-origin uses credentials same-origin", async (t) => {
  const markdown = [
    "[a](sandbox:/mnt/data/proto-rel.txt)",
    "[b](sandbox:/mnt/data/foreign.txt)",
    "[c](sandbox:/mnt/data/same-rel.txt)",
    "[d](sandbox:/mnt/data/same-abs.txt)",
  ].join(" ");
  const links = {
    "/mnt/data/proto-rel.txt": { download_url: "//evil.example/secret.txt", mime_type: "text/plain", file_size_bytes: 5 },
    "/mnt/data/foreign.txt": { download_url: "https://evil.example/secret.txt", mime_type: "text/plain", file_size_bytes: 5 },
    "/mnt/data/same-rel.txt": { download_url: "/backend-api/estuary/content?id=1", mime_type: "text/plain", file_size_bytes: 5 },
    "/mnt/data/same-abs.txt": { download_url: "https://chatgpt.com/backend-api/estuary/content?id=2", mime_type: "text/plain", file_size_bytes: 5 },
  };
  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => true },
    fetchImpl: async (address) => {
      if (address === "/api/auth/session") {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => ({ accessToken: "tok" }) };
      }
      if (address === `/backend-api/conversation/${ID_A}`) {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => chatGptConversationData("m1", markdown) };
      }
      if (address.startsWith(`/backend-api/conversation/${ID_A}/interpreter/download?`)) {
        const parsed = new URL(address, "https://chatgpt.com");
        const sandboxPath = parsed.searchParams.get("sandbox_path");
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => links[sandboxPath] };
      }
      if (address === "https://chatgpt.com/backend-api/estuary/content?id=1") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "text/plain" }),
          body: makeStreamBody([new TextEncoder().encode("one")]),
        };
      }
      if (address === "https://chatgpt.com/backend-api/estuary/content?id=2") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "text/plain" }),
          body: makeStreamBody([new TextEncoder().encode("two")]),
        };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });

  await env.run({ format: "markdown" });
  const blobFetches = env.fetches.filter((f) => f.address.includes("estuary") || f.address.includes("evil.example"));
  assert.deepEqual(blobFetches.map((f) => f.address), [
    "https://chatgpt.com/backend-api/estuary/content?id=1",
    "https://chatgpt.com/backend-api/estuary/content?id=2",
  ]);
  assert.ok(blobFetches.every((f) => f.init.credentials === "same-origin"), "downloads must use credentials: same-origin");

  const files = env.getSupplements().chatgptFiles;
  assert.equal(files.find((f) => f.name === "proto-rel.txt").failed, true);
  assert.equal(files.find((f) => f.name === "foreign.txt").failed, true);
  assert.equal(files.find((f) => f.name === "same-rel.txt").text, "one");
  assert.equal(files.find((f) => f.name === "same-abs.txt").text, "two");
});

test("Finding 2: same-origin image fetches use credentials same-origin and cross-origin omit credentials", async (t) => {
  const html = `<title>Imgs</title><main><article data-message-author-role="assistant"><div class="markdown"><p>` +
    `<img src="https://chatgpt.com/assets/a.png" alt="a"><img src="https://cdn.example/b.png" alt="b">` +
    `</p></div></article></main>`;
  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    html,
    coreOverrides: { hasContentCards: () => false },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: makeHeaders({ "content-type": "image/png" }),
      body: makeStreamBody([new Uint8Array([1, 2, 3, 4])]),
    }),
  });
  await env.run({ format: "html" });
  const same = env.fetches.find((f) => f.address === "https://chatgpt.com/assets/a.png");
  const cross = env.fetches.find((f) => f.address === "https://cdn.example/b.png");
  assert.equal(same.init.credentials, "same-origin");
  assert.equal(cross.init.credentials, "omit");
  assert.equal(cross.init.mode, "cors");
});

// ------------------------------------------------------------ Finding 3

test("Finding 3: fetchBlob checks content-length first and cancels streaming body as soon as limit is exceeded", async (t) => {
  const declaredState = {};
  const streamOverState = {};
  const okState = {};
  const markdown = [
    "[declared](sandbox:/mnt/data/declared.txt)",
    "[stream-over](sandbox:/mnt/data/stream-over.txt)",
    "[fallback-over](sandbox:/mnt/data/fallback-over.txt)",
    "[ok](sandbox:/mnt/data/ok.csv)",
  ].join(" ");
  const links = {
    "/mnt/data/declared.txt": { download_url: "/dl/declared", mime_type: "text/plain", file_size_bytes: 0 },
    "/mnt/data/stream-over.txt": { download_url: "/dl/stream-over", mime_type: "text/plain", file_size_bytes: 0 },
    "/mnt/data/fallback-over.txt": { download_url: "/dl/fallback-over", mime_type: "text/plain", file_size_bytes: 0 },
    "/mnt/data/ok.csv": { download_url: "/dl/ok", mime_type: "text/csv; charset=utf-8", file_size_bytes: 0 },
  };

  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => true },
    fetchImpl: async (address) => {
      if (address === "/api/auth/session") {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => ({ accessToken: "tok" }) };
      }
      if (address === `/backend-api/conversation/${ID_A}`) {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => chatGptConversationData("m1", markdown) };
      }
      if (address.startsWith(`/backend-api/conversation/${ID_A}/interpreter/download?`)) {
        const sandboxPath = new URL(address, "https://chatgpt.com").searchParams.get("sandbox_path");
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => links[sandboxPath] };
      }
      if (address === "https://chatgpt.com/dl/declared") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-length": String(9 * MB), "content-type": "text/plain" }),
          body: makeStreamBody([() => { throw new Error("must not read body when content-length exceeds limit"); }], declaredState),
        };
      }
      if (address === "https://chatgpt.com/dl/stream-over") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "text/plain" }),
          body: makeStreamBody([
            new Uint8Array(5 * MB),
            new Uint8Array(4 * MB),
            () => { throw new Error("must not read chunk after exceeding MAX_FILE_BYTES"); },
          ], streamOverState),
        };
      }
      if (address === "https://chatgpt.com/dl/fallback-over") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "text/plain" }),
          blob: async () => ({ size: 9 * MB, type: "text/plain" }),
        };
      }
      if (address === "https://chatgpt.com/dl/ok") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "text/csv; charset=utf-8" }),
          body: makeStreamBody([new TextEncoder().encode("a,b\n"), new TextEncoder().encode("1,2\n")], okState),
        };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });

  await env.run({ format: "markdown" });
  const files = env.getSupplements().chatgptFiles;
  const declared = files.find((f) => f.name === "declared.txt");
  const streamOver = files.find((f) => f.name === "stream-over.txt");
  const fallbackOver = files.find((f) => f.name === "fallback-over.txt");
  const ok = files.find((f) => f.name === "ok.csv");

  assert.equal(declaredState.reads, 0);
  assert.equal(declaredState.cancelled, true);
  assert.equal(declared.tooLarge, 9 * MB);
  assert.equal(declared.tooLargeAtLeast, undefined, "a declared size is the size");
  assert.equal(declared.text, null);

  assert.equal(streamOverState.reads, 2);
  assert.equal(streamOverState.cancelled, true);
  assert.equal(streamOverState.released, true);
  // Codex review 2026-12-03: the stream stopped at the limit, so the size is
  // only known to be more than that, and is not given as the file's size.
  assert.equal(streamOver.tooLarge, 8 * MB);
  assert.equal(streamOver.tooLargeAtLeast, true);
  assert.ok(!streamOver.size || streamOver.size === 0, `size: ${streamOver.size}`);
  assert.equal(streamOver.text, null);

  assert.equal(fallbackOver.tooLarge, 9 * MB);
  assert.equal(fallbackOver.tooLargeAtLeast, undefined);
  assert.equal(fallbackOver.text, null);

  assert.equal(ok.text, "a,b\n1,2\n");
  assert.equal(ok.size, 8);
  assert.equal(okState.released, true);
});

test("Finding 3: fetchImage streams with size cap and gatherImages normalizes MIME type and rejects empty or non-image types", async (t) => {
  const overStreamState = {};
  const declaredState = {};
  let capturedImages = null;
  const html = `<title>ImgStream</title><main><article data-message-author-role="assistant"><div class="markdown"><p>` +
    `<img src="https://chatgpt.com/i/ok.jpg" alt="ok">` +
    `<img src="https://chatgpt.com/i/stream-over.png" alt="over">` +
    `<img src="https://chatgpt.com/i/declared-over.png" alt="declared">` +
    `<img src="https://chatgpt.com/i/empty-type" alt="empty">` +
    `<img src="https://chatgpt.com/i/not-image" alt="html">` +
    `</p></div></article></main>`;

  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    html,
    coreOverrides: { hasContentCards: () => false },
    htmlRenderer: {
      serializeHtml: (conversation, options) => {
        capturedImages = { ...options.images };
        return { html: "<!doctype html><p>ok</p>", warnings: conversation.warnings || [] };
      },
    },
    fetchImpl: async (address) => {
      if (address === "https://chatgpt.com/i/ok.jpg") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "IMAGE/JPEG; charset=utf-8" }),
          body: makeStreamBody([new Uint8Array([0xff, 0xd8]), new Uint8Array([0xff, 0xd9])]),
        };
      }
      if (address === "https://chatgpt.com/i/stream-over.png") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "image/png" }),
          body: makeStreamBody([
            new Uint8Array(6 * MB),
            new Uint8Array(5 * MB),
            () => { throw new Error("must not read past MAX_IMAGE_BYTES"); },
          ], overStreamState),
        };
      }
      if (address === "https://chatgpt.com/i/declared-over.png") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-length": String(11 * MB), "content-type": "image/png" }),
          body: makeStreamBody([() => { throw new Error("must not read when content-length exceeds limit"); }], declaredState),
        };
      }
      if (address === "https://chatgpt.com/i/empty-type") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders(),
          body: makeStreamBody([new Uint8Array([1, 2, 3, 4])]),
        };
      }
      if (address === "https://chatgpt.com/i/not-image") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "text/html; charset=utf-8" }),
          body: makeStreamBody([new TextEncoder().encode("<html></html>")]),
        };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });

  await env.run({ format: "html" });
  assert.equal(overStreamState.reads, 2);
  assert.equal(overStreamState.cancelled, true);
  assert.equal(declaredState.reads, 0);
  assert.equal(declaredState.cancelled, true);
  assert.deepEqual(Object.keys(capturedImages), ["https://chatgpt.com/i/ok.jpg"]);
  assert.match(capturedImages["https://chatgpt.com/i/ok.jpg"].dataUrl, /^data:image\/jpeg;base64,/);
});

// ------------------------------------------------------------ Finding 4

test("Finding 4: plain ChatGPT page without content cards makes no supplement fetch; with a card (or snapshot card) it does", async (t) => {
  // Without cards: 0 fetches.
  const plain = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => false },
  });
  await plain.run({ format: "markdown" });
  assert.equal(plain.fetches.length, 0);
  assert.equal(plain.getSupplements(), undefined);

  // With a card on a snapshot clone (not in live document): fetches session and conversation.
  const domSnap = new JSDOM(`<div data-card="1"></div>`).window.document.firstElementChild;
  const withSnapCard = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    snapshots: [{ clone: domSnap }],
    coreOverrides: {
      hasContentCards: (root, siteId) => {
        assert.equal(siteId, "chatgpt");
        return root === domSnap;
      },
    },
    fetchImpl: async (address) => {
      if (address === "/api/auth/session") {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => ({ accessToken: "tok" }) };
      }
      if (address === `/backend-api/conversation/${ID_A}`) {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => chatGptConversationData("m1", "done") };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });
  await withSnapCard.run({ format: "markdown" });
  assert.deepEqual(withSnapCard.fetches.map((f) => f.address), [
    "/api/auth/session",
    `/backend-api/conversation/${ID_A}`,
  ]);

  // Older core without hasContentCards keeps previous behavior (reads ChatGPT).
  const legacy = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: undefined },
    fetchImpl: async (address) => {
      if (address === "/api/auth/session") {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => ({ accessToken: "tok" }) };
      }
      if (address === `/backend-api/conversation/${ID_A}`) {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => chatGptConversationData("m1", "done") };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });
  await legacy.run({ format: "markdown" });
  assert.deepEqual(legacy.fetches.map((f) => f.address), [
    "/api/auth/session",
    `/backend-api/conversation/${ID_A}`,
  ]);
});

test("a source chip without an address makes the export read the conversation and link it", async (t) => {
  const data = chatGptConversationData("m1", "Launch in May. <Cite refs={[\"a1\",\"a2\"]}/>");
  const item = (ref, name) => ({ ref_id: ref, refs: [ref], source_label: name, url: `https://${ref}.example/faq` });
  data.mapping.m1.message.metadata = { model_dil_v2: { appData: { opGenui: { componentResults: {
    r1: { componentName: "Cite", status: "resolved", state: { items: [item("a1", "Orbit Hall"), item("a2", "Orbit Cafe")] } },
  } } } } };
  const env = loadEnv(t, {
    html: `<title>Test</title><main><article data-message-author-role="assistant" data-message-id="m1"><div class="markdown"><div>Launch in May. ` +
      `<span aria-label="Orbit Hall +1" data-d-component="popover-trigger" role="button"><span data-d-component="badge"><span data-d-component="favicon"><img src="https://icons.example/x"></span>` +
      `<span>Orbit Hall</span><span>+1</span></span></span></div></div></article></main>`,
    fetchImpl: async (address) => {
      if (address === "/api/auth/session") {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => ({ accessToken: "tok" }) };
      }
      if (address === `/backend-api/conversation/${ID_A}`) {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => data };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });
  const result = await env.run({ format: "markdown" });
  assert.deepEqual(env.fetches.map((entry) => entry.address), ["/api/auth/session", `/backend-api/conversation/${ID_A}`]);
  assert.deepEqual(JSON.parse(JSON.stringify(env.getSupplements().chatgptCitations)),
    [{ messageId: "m1", name: "Orbit Hall", more: 1, url: "https://a1.example/faq" }]);
  assert.match(JSON.stringify(result), /Launch in May\. \[Orbit Hall\]\(https:\/\/a1\.example\/faq\)/);
});

// ------------------------------------------------------------ Finding 5

test("Finding 5(a): blob images past MAX_IMAGES are counted in the missing blob image warning", async (t) => {
  const total = 302;
  const addresses = Array.from({ length: total }, (_, index) => `blob:https://chatgpt.com/img-${index}`);
  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: {
      hasContentCards: () => false,
      extractConversation: (document, extractionOptions) => {
        const conv = exporter.extractConversation(document, extractionOptions);
        conv.htmlTokens.images = addresses;
        return conv;
      },
    },
    htmlRenderer: {
      serializeHtml: (conversation, options) => ({
        html: "<!doctype html><p>ok</p>",
        warnings: [...(conversation.warnings || [])],
        imageCount: Object.keys(options.images).length,
      }),
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: makeHeaders({ "content-type": "image/png" }),
      body: makeStreamBody([new Uint8Array([1, 2, 3])]),
    }),
  });

  const result = await env.run({ format: "html" });
  assert.equal(env.fetches.length, 300);
  assert.ok(
    result.warnings.includes("2 images that only existed in the open page (uploads or generated images) could not be saved in the file; they are shown by their descriptions."),
    result.warnings.join("\n"),
  );
});

test("Finding 5(b): navigating away during image fetch prevents screenshot capture of another conversation", async (t) => {
  const html = `<title>Nav</title><main><article data-message-author-role="assistant"><div class="markdown"><p>` +
    `<img id="pic" src="https://chatgpt.com/img/pic.png" alt="pic">` +
    `</p></div></article></main>`;
  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    html,
    coreOverrides: { hasContentCards: () => false },
    fetchImpl: async (_address, _init, window) => {
      window.history.pushState({}, "", `/c/${ID_B}`);
      return { ok: false, status: 403, headers: makeHeaders() };
    },
  });
  const img = env.window.document.getElementById("pic");
  Object.defineProperty(img, "complete", { value: true });
  Object.defineProperty(img, "naturalWidth", { value: 200 });
  Object.defineProperty(img, "naturalHeight", { value: 200 });
  img.getBoundingClientRect = () => ({ left: 10, top: 10, right: 210, bottom: 210, width: 200, height: 200 });

  await assert.rejects(env.run({ format: "html" }), /Another conversation was opened in this tab/);
  assert.equal(env.messages.filter((m) => m.kind === "capture-visual").length, 0);
});

test("Finding 5(c): export size loop evicts http(s) images before blob images and warns separately for evicted blob images", async (t) => {
  const webUrl = "https://cdn.example/photo.png";
  const blobUrl = "blob:https://chatgpt.com/upload-1";
  const webBytes = new Uint8Array(Math.floor(1.5 * MB));
  const blobBytes = new Uint8Array(Math.floor(1.8 * MB));

  // Subcase 1: evicting only the http(s) image is enough even though the blob image is larger.
  const keptSnapshots = [];
  const envPreferBlob = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: {
      hasContentCards: () => false,
      extractConversation: (document, extractionOptions) => {
        const conv = exporter.extractConversation(document, extractionOptions);
        conv.htmlTokens.images = [webUrl, blobUrl];
        return conv;
      },
    },
    htmlRenderer: {
      serializeHtml: (conversation, options) => {
        keptSnapshots.push(Object.keys(options.images).sort());
        const imgPayload = Object.values(options.images).map((entry) => entry.dataUrl).join("");
        const warnings = [...(conversation.warnings || [])];
        return { html: "x".repeat(53 * MB) + imgPayload + warnings.join(""), warnings };
      },
    },
    fetchImpl: async (address) => ({
      ok: true,
      status: 200,
      headers: makeHeaders({ "content-type": "image/png" }),
      body: makeStreamBody([address === webUrl ? webBytes : blobBytes]),
    }),
  });
  const res1 = await envPreferBlob.run({ format: "html" });
  assert.deepEqual(keptSnapshots[keptSnapshots.length - 1], [blobUrl], "blob image stays while web image is evicted first");
  assert.ok(res1.warnings.some((w) => /1 image was not stored in the file.*it loads from the web/.test(w)), res1.warnings.join("\n"));
  assert.ok(!res1.warnings.some((w) => /only existed in the open page/.test(w)), res1.warnings.join("\n"));

  // Subcase 2: both images must be evicted; blob image gets its own warning instead of "loads from the web".
  const envEvictBoth = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: {
      hasContentCards: () => false,
      extractConversation: (document, extractionOptions) => {
        const conv = exporter.extractConversation(document, extractionOptions);
        conv.htmlTokens.images = [webUrl, blobUrl];
        return conv;
      },
    },
    htmlRenderer: {
      serializeHtml: (conversation, options) => {
        const imgPayload = Object.values(options.images).map((entry) => entry.dataUrl).join("");
        const warnings = [...(conversation.warnings || [])];
        return { html: "x".repeat(55 * MB) + imgPayload + warnings.join(""), warnings };
      },
    },
    fetchImpl: async (address) => ({
      ok: true,
      status: 200,
      headers: makeHeaders({ "content-type": "image/png" }),
      body: makeStreamBody([address === webUrl ? webBytes : blobBytes]),
    }),
  });
  const res2 = await envEvictBoth.run({ format: "html" });
  assert.ok(res2.warnings.some((w) => /1 image was not stored in the file.*it loads from the web/.test(w)), res2.warnings.join("\n"));
  assert.ok(
    res2.warnings.includes("1 image that only existed in the open page (an upload or a generated image) was left out to keep the export within Chrome's size limit; it is shown by its description."),
    res2.warnings.join("\n"),
  );
});

// ------------------------------------------------------------ Finding 6

test("Finding 6: an over-budget web page artifact does not hide a missing inline visual replay warning", async (t) => {
  // Each page fits MAX_SOURCE_CHARS (2 MiB) so geminiDocument accepts it, and
  // 10 of them (~2.6 MiB base64 each) exceed REPLAY_BUDGET_CHARS (24 MiB) so
  // the last page is over budget.
  const pageHtml = "<!doctype html><p>" + "a".repeat(Math.floor(1.95 * MB)) + "</p>";
  const pages = Array.from({ length: 10 }, (_, index) => ({
    type: "content",
    key: `content-${index + 1}`,
    runnable: true,
    text: pageHtml,
    name: "index.html",
    title: `Big Page ${index + 1}`,
  }));
  const env = loadEnv(t, {
    url: `https://claude.ai/chat/${ID_A}`,
    includeReplay: true,
    coreOverrides: {
      hasContentCards: () => false,
      extractConversation: (document, extractionOptions) => {
        const conv = exporter.extractConversation(document, extractionOptions);
        conv.htmlTokens.items = [
          { type: "visual", key: "v1-0", kind: "visualize", title: "Chart" },
          ...pages,
        ];
        return conv;
      },
    },
    htmlRenderer: {
      serializeHtml: (conversation) => ({ html: "<!doctype html><p>ok</p>", warnings: [...(conversation.warnings || [])] }),
    },
    fetchImpl: async () => ({ ok: false, status: 401, headers: makeHeaders() }),
  });

  const result = await env.run({ format: "html" });
  assert.ok(
    result.warnings.includes("1 visual has no interactive version: its code could not be read from the site or cannot run here."),
    result.warnings.join("\n"),
  );
  assert.ok(
    result.warnings.includes("3 interactive versions were left out to keep the export within Chrome's size limit."),
    result.warnings.join("\n"),
  );
});

// ------------------------------------------------------------ Finding 7

// A stand-in HTML renderer whose page size depends on what is left out and on
// the warnings it carries, and that counts the cards' downloads and texts the
// way src/html-export.js does (stats).
function sizedRenderer(calls, counts, sizeFor) {
  return {
    serializeHtml: (conversation, options) => {
      const omitDownloads = Boolean(options.omitContentDownloads);
      const omitText = Boolean(options.omitContentText);
      calls.push({ omitDownloads, omitText });
      const warnings = [...(conversation.warnings || [])];
      const stats = {
        contentDownloads: omitDownloads || omitText ? 0 : counts.downloads,
        contentTexts: omitText ? 0 : counts.texts,
      };
      return { html: "x".repeat(sizeFor({ omitDownloads, omitText, warnings })), warnings, stats };
    },
  };
}

const LIMIT = 56 * MB;

test("Finding 7: export size loop retries with omitContentDownloads and then omitContentText when still over limit", async (t) => {
  // Subcase A: leaving out the download copies is enough; the count comes
  // from the render.
  const callsA = [];
  const envA = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => false },
    htmlRenderer: sizedRenderer(callsA, { downloads: 2, texts: 2 }, ({ omitDownloads }) => (omitDownloads ? 40 * MB : 58 * MB)),
  });
  const resA = await envA.run({ format: "html" });
  assert.deepEqual(callsA, [
    { omitDownloads: false, omitText: false },
    { omitDownloads: true, omitText: false },
  ]);
  assert.ok(
    resA.warnings.includes("The downloadable copies of 2 files were left out to keep the export within Chrome's size limit."),
    resA.warnings.join("\n"),
  );
  assert.ok(!resA.warnings.some((w) => /content of .* was left out/.test(w)));

  // Subcase B: still over the limit without the downloads, so the content
  // is left out too.
  const callsB = [];
  const envB = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => false },
    htmlRenderer: sizedRenderer(callsB, { downloads: 1, texts: 1 },
      ({ omitDownloads, omitText }) => (omitText ? 30 * MB : omitDownloads ? 57 * MB : 60 * MB)),
  });
  const resB = await envB.run({ format: "html" });
  assert.deepEqual(callsB, [
    { omitDownloads: false, omitText: false },
    { omitDownloads: true, omitText: false },
    { omitDownloads: true, omitText: true },
  ]);
  assert.ok(
    resB.warnings.includes("The downloadable copy of 1 file was left out to keep the export within Chrome's size limit."),
    resB.warnings.join("\n"),
  );
  assert.ok(
    resB.warnings.includes("The content of 1 artifact or file was left out to keep the export within Chrome's size limit."),
    resB.warnings.join("\n"),
  );
  for (const warning of [...resA.warnings, ...resB.warnings]) {
    assert.ok(!warning.includes("—"), `warning must not contain em-dash: ${warning}`);
  }
});

// Codex review 2026-12-03: the warnings are part of the page that is measured,
// nothing is said to be left out when there was nothing to leave out, and a
// page that still does not fit is an error, not a download Chrome refuses.
test("the export's size is measured with its warnings, and an export that cannot fit fails clearly", async (t) => {
  // Without the downloads it fits only before its warning is added.
  const callsC = [];
  const envC = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => false },
    htmlRenderer: sizedRenderer(callsC, { downloads: 3, texts: 3 }, ({ omitDownloads, omitText, warnings }) =>
      (omitText ? 30 * MB : omitDownloads ? LIMIT - 50 + 100 * warnings.length : 60 * MB)),
  });
  const resC = await envC.run({ format: "html" });
  assert.deepEqual(callsC.map((call) => [call.omitDownloads, call.omitText]), [[false, false], [true, false], [true, true]]);
  assert.ok(resC.content.length <= LIMIT);
  assert.ok(resC.warnings.includes("The content of 3 artifacts or files was left out to keep the export within Chrome's size limit."), resC.warnings.join("\n"));

  // No cards: nothing to leave out, no warning about cards, and an error
  // that says what to do.
  const callsD = [];
  const envD = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => false },
    htmlRenderer: sizedRenderer(callsD, { downloads: 0, texts: 0 }, () => 60 * MB),
  });
  await assert.rejects(envD.run({ format: "html" }),
    /too large to export as one HTML file \(60 MB; Chrome's limit for the export is 56 MB\).*Export it as Markdown instead\./);
  assert.deepEqual(callsD, [{ omitDownloads: false, omitText: false }]);

  // Cards whose content is left out and it still does not fit.
  const callsE = [];
  const envE = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => false },
    htmlRenderer: sizedRenderer(callsE, { downloads: 1, texts: 1 }, () => 60 * MB),
  });
  await assert.rejects(envE.run({ format: "html" }), /too large to export as one HTML file/);
  assert.equal(callsE.length, 3);
});

// ------------------------------------------------------------ Finding 8

test("Finding 8: ChatGPT file entries set tooLarge and failed flags for every skip and error condition", async (t) => {
  const markdown = [
    "[1](sandbox:/mnt/data/declared-big.txt)",
    "[2](sandbox:/mnt/data/stream-big.txt)",
    "[3](sandbox:/mnt/data/bin1.bin)",
    "[4](sandbox:/mnt/data/bin2.bin)",
    "[5](sandbox:/mnt/data/bin3-over-budget.bin)",
    "[6](sandbox:/mnt/data/no-link.txt)",
    "[7](sandbox:/mnt/data/bad-link.txt)",
    "[8](sandbox:/mnt/data/http-error.txt)",
    "[9](sandbox:/mnt/data/ok.csv)",
  ].join(" ");
  const fiveMb = 5 * MB;
  const threeMb = 3 * MB;
  const links = {
    "/mnt/data/declared-big.txt": { status: 200, body: { download_url: "/dl/declared-big", mime_type: "text/plain", file_size_bytes: 9 * MB } },
    "/mnt/data/stream-big.txt": { status: 200, body: { download_url: "/dl/stream-big", mime_type: "text/plain", file_size_bytes: 0 } },
    "/mnt/data/bin1.bin": { status: 200, body: { download_url: "/dl/bin1", mime_type: "application/octet-stream", file_size_bytes: fiveMb } },
    "/mnt/data/bin2.bin": { status: 200, body: { download_url: "/dl/bin2", mime_type: "application/octet-stream", file_size_bytes: fiveMb } },
    "/mnt/data/bin3-over-budget.bin": { status: 200, body: { download_url: "/dl/bin3", mime_type: "application/octet-stream", file_size_bytes: 0 } },
    "/mnt/data/no-link.txt": { status: 404, body: null },
    "/mnt/data/bad-link.txt": { status: 200, body: { download_url: "//evil.example/x", mime_type: "text/plain", file_size_bytes: 10 } },
    "/mnt/data/http-error.txt": { status: 200, body: { download_url: "/dl/http-error", mime_type: "text/plain", file_size_bytes: 10 } },
    "/mnt/data/ok.csv": { status: 200, body: { download_url: "/dl/ok", mime_type: "text/csv", file_size_bytes: 8 } },
  };
  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => true },
    htmlRenderer: {
      serializeHtml: (conversation) => ({ html: "<!doctype html><p>ok</p>", warnings: [...(conversation.warnings || [])] }),
    },
    fetchImpl: async (address) => {
      if (address === "/api/auth/session") {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => ({ accessToken: "tok" }) };
      }
      if (address === `/backend-api/conversation/${ID_A}`) {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => chatGptConversationData("m1", markdown) };
      }
      if (address.startsWith(`/backend-api/conversation/${ID_A}/interpreter/download?`)) {
        const sandboxPath = new URL(address, "https://chatgpt.com").searchParams.get("sandbox_path");
        const spec = links[sandboxPath];
        return { ok: spec.status === 200, status: spec.status, headers: makeHeaders(), json: async () => spec.body };
      }
      if (address === "https://chatgpt.com/dl/stream-big") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "text/plain" }),
          body: makeStreamBody([new Uint8Array(5 * MB), new Uint8Array(4 * MB)]),
        };
      }
      if (address === "https://chatgpt.com/dl/bin1" || address === "https://chatgpt.com/dl/bin2") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "application/octet-stream" }),
          body: makeStreamBody([new Uint8Array(fiveMb)]),
        };
      }
      if (address === "https://chatgpt.com/dl/bin3") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "application/octet-stream" }),
          body: makeStreamBody([new Uint8Array(threeMb)]),
        };
      }
      if (address === "https://chatgpt.com/dl/http-error") {
        return { ok: false, status: 500, headers: makeHeaders() };
      }
      if (address === "https://chatgpt.com/dl/ok") {
        return {
          ok: true,
          status: 200,
          headers: makeHeaders({ "content-type": "text/csv" }),
          body: makeStreamBody([new TextEncoder().encode("a,b\n1,2\n")]),
        };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });

  await env.run({ format: "html" });
  const files = env.getSupplements().chatgptFiles;
  const byName = (name) => files.find((f) => f.name === name);

  assert.equal(byName("declared-big.txt").tooLarge, 9 * MB);
  assert.equal(byName("declared-big.txt").failed, undefined);

  // Stopped at the 8 MB limit: only a lower bound.
  assert.equal(byName("stream-big.txt").tooLarge, 8 * MB);
  assert.equal(byName("stream-big.txt").tooLargeAtLeast, true);
  assert.equal(byName("stream-big.txt").failed, undefined);

  assert.ok(byName("bin1.bin").dataUrl.startsWith("data:application/octet-stream;base64,"));
  assert.ok(byName("bin2.bin").dataUrl.startsWith("data:application/octet-stream;base64,"));
  assert.equal(byName("bin3-over-budget.bin").dataUrl, undefined);
  // Codex review 2026-12-03: left out for the budget of all stored files, not
  // as a file larger than the export reads (it is 3 MB).
  assert.equal(byName("bin3-over-budget.bin").overBudget, true);
  assert.equal(byName("bin3-over-budget.bin").tooLarge, undefined);
  assert.equal(byName("bin3-over-budget.bin").failed, undefined);

  assert.equal(byName("no-link.txt").failed, true);
  assert.equal(byName("no-link.txt").tooLarge, undefined);

  assert.equal(byName("bad-link.txt").failed, true);
  assert.equal(byName("bad-link.txt").tooLarge, undefined);

  assert.equal(byName("http-error.txt").failed, true);
  assert.equal(byName("http-error.txt").tooLarge, undefined);

  assert.equal(byName("ok.csv").text, "a,b\n1,2\n");
  assert.equal(byName("ok.csv").failed, undefined);
  assert.equal(byName("ok.csv").tooLarge, undefined);
});

// ------------------------------------------------- Codex review 2026-12-03

test("another conversation opened while the options load, or during the scan, stops the export", async (t) => {
  // While the options load: the start address was taken before.
  const envOptions = loadEnv(t, { url: `https://chatgpt.com/c/${ID_A}`, coreOverrides: { hasContentCards: () => true } });
  envOptions.window.ChatMarkdownExporterOptions = {
    loadOptions: async () => {
      envOptions.window.history.pushState({}, "", `/c/${ID_B}`);
      return { ...DEFAULTS };
    },
  };
  await assert.rejects(envOptions.run({ format: "markdown" }), /Another conversation was opened in this tab/);
  assert.deepEqual(envOptions.fetches, [], "nothing is requested for either conversation");

  // During the scan: away and back (pushState only, no event) still stops it.
  let stopAsked = null;
  const envScan = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: {
      hasContentCards: () => true,
      collectVirtualizedConversation: async (options) => {
        assert.equal(options.shouldStop(), false, "nothing changed yet");
        options.window.history.pushState({}, "", `/c/${ID_B}`);
        await new Promise((resolve) => setTimeout(resolve, 250));
        options.window.history.pushState({}, "", `/c/${ID_A}`);
        stopAsked = options.shouldStop();
        throw new Error("The conversation scan was stopped.");
      },
    },
  });
  await assert.rejects(envScan.run({ format: "html" }), /Another conversation was opened in this tab/);
  assert.equal(stopAsked, true, "the scan is told to stop although the address is back");
  assert.deepEqual(envScan.fetches, []);
});

test("a binary file is stored when its exact data: URL fits what is left, though an estimate would not", async (t) => {
  // 7 MB as base64 leaves about 6.67 M characters of the 16 M budget; 4.9 MB
  // takes about 6.53 M exactly, but 1.4 times its size would be 6.86 M.
  const sizes = { "first.bin": 7 * MB, "second.bin": Math.round(4.9 * MB) };
  const markdown = Object.keys(sizes).map((name) => `[${name}](sandbox:/mnt/data/${name})`).join(" ");
  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => true },
    htmlRenderer: { serializeHtml: (conversation) => ({ html: "<!doctype html><p>ok</p>", warnings: [...(conversation.warnings || [])], stats: {} }) },
    fetchImpl: async (address) => {
      if (address === "/api/auth/session") {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => ({ accessToken: "tok" }) };
      }
      if (address === `/backend-api/conversation/${ID_A}`) {
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => chatGptConversationData("m1", markdown) };
      }
      if (address.startsWith(`/backend-api/conversation/${ID_A}/interpreter/download?`)) {
        const name = new URL(address, "https://chatgpt.com").searchParams.get("sandbox_path").split("/").pop();
        return { ok: true, status: 200, headers: makeHeaders(), json: async () => ({ download_url: `/dl/${name}`, mime_type: "application/octet-stream", file_size_bytes: sizes[name] }) };
      }
      const name = address.replace("https://chatgpt.com/dl/", "");
      if (sizes[name]) {
        return { ok: true, status: 200, headers: makeHeaders({ "content-type": "application/octet-stream" }), body: makeStreamBody([new Uint8Array(sizes[name])]) };
      }
      return { ok: false, status: 404, headers: makeHeaders() };
    },
  });
  await env.run({ format: "html" });
  const files = env.getSupplements().chatgptFiles;
  for (const name of Object.keys(sizes)) {
    const file = files.find((entry) => entry.name === name);
    assert.ok(file.dataUrl, `${name} is stored`);
    assert.equal(file.dataUrl.length, "data:application/octet-stream;base64,".length + 4 * Math.ceil(sizes[name] / 3));
    assert.equal(file.tooLarge, undefined);
  }
});

// ------------------------------------- Codex re-check 2026-12-03 (second round)

test("an export started for another page than the tab shows stops before it reads anything", async (t) => {
  const env = loadEnv(t, { url: `https://chatgpt.com/c/${ID_A}`, coreOverrides: { hasContentCards: () => true } });
  await assert.rejects(env.run({ format: "markdown", expectedPage: `https://chatgpt.com/c/${ID_B}` }), /Another conversation was opened in this tab/);
  assert.deepEqual(env.fetches, []);
  const same = loadEnv(t, { url: `https://chatgpt.com/c/${ID_A}`, coreOverrides: { hasContentCards: () => false } });
  const result = await same.run({ format: "markdown", expectedPage: `https://chatgpt.com/c/${ID_A}` });
  assert.match(result.content, /Hello/);
});

test("a conversation opened and left again within one tick is still noticed (the Navigation API)", async (t) => {
  let stopAsked = null;
  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: {
      hasContentCards: () => false,
      collectVirtualizedConversation: async (options) => {
        const win = options.window;
        win.history.pushState({}, "", `/c/${ID_B}`);
        win.navigation.dispatchEvent(new win.Event("currententrychange"));
        win.history.pushState({}, "", `/c/${ID_A}`);
        win.navigation.dispatchEvent(new win.Event("currententrychange"));
        stopAsked = options.shouldStop();
        throw new Error("The conversation scan was stopped.");
      },
    },
  });
  env.window.navigation = new env.window.EventTarget();
  await assert.rejects(env.run({ format: "html" }), /Another conversation was opened in this tab/);
  assert.equal(stopAsked, true, "noticed without waiting for the poll");
});

test("pictures that each free too little are all left out after the eight rounds, and the export fits", async (t) => {
  const big = `data:image/png;base64,${"A".repeat(2 * MB)}`;
  const pictures = {};
  for (let index = 1; index <= 9; index += 1) {
    pictures[`p${index}`] = { dataUrl: big, width: 800, height: 600 };
  }
  pictures.p10 = { dataUrl: "data:image/png;base64,AAAA", width: 8, height: 8 };
  const kept = [];
  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    pictures,
    coreOverrides: { hasContentCards: () => false },
    htmlRenderer: {
      // The small picture is what makes the page too large.
      serializeHtml: (conversation, options) => {
        kept.push(Object.keys(options.visualImages || {}).length);
        const warnings = [...(conversation.warnings || [])];
        return { html: "x".repeat(options.visualImages && options.visualImages.p10 ? LIMIT + 100 : LIMIT - 1000), warnings, stats: { contentDownloads: 0, contentTexts: 0 } };
      },
    },
  });
  const result = await env.run({ format: "html" });
  assert.deepEqual(kept, [10, 9, 8, 7, 6, 5, 4, 3, 2, 0]);
  assert.ok(result.warnings.includes("10 pictures were left out to keep the export within Chrome's size limit; their visuals are shown as labelled boxes."), result.warnings.join("\n"));
});

test("the size counted is the size in the message: quotes take two bytes there", async (t) => {
  const env = loadEnv(t, {
    url: `https://chatgpt.com/c/${ID_A}`,
    coreOverrides: { hasContentCards: () => false },
    htmlRenderer: {
      serializeHtml: (conversation) => ({ html: "\"".repeat(30 * MB), warnings: [...(conversation.warnings || [])], stats: { contentDownloads: 0, contentTexts: 0 } }),
    },
  });
  await assert.rejects(env.run({ format: "html" }), /too large to export as one HTML file \(60 MB; Chrome's limit for the export is 56 MB\)/);
});

// Codex final pass 2026-12-03: a page whose modules import its other files
// runs from the copy with them linked in.
test("a web page artifact runs from its linked copy when it has one", async (t) => {
  let replays = null;
  const env = loadEnv(t, {
    url: `https://claude.ai/chat/${ID_A}`,
    includeReplay: true,
    coreOverrides: {
      hasContentCards: () => false,
      extractConversation: (document, extractionOptions) => {
        const conv = exporter.extractConversation(document, extractionOptions);
        conv.htmlTokens.items = [{
          type: "content", key: "content-1", runnable: true, name: "index.html", title: "Chart",
          text: "<!doctype html><p>Chart</p><script type=\"module\">import \"./chart.js\";</script>",
          runText: "<!doctype html><p>Chart</p><script type=\"module\">import \"data:text/javascript;charset=utf-8,linked%20module\";</script>",
        }];
        return conv;
      },
    },
    htmlRenderer: {
      serializeHtml: (conversation, options) => {
        replays = options.visualReplays;
        return { html: "<!doctype html><p>ok</p>", warnings: [...(conversation.warnings || [])] };
      },
    },
    fetchImpl: async () => ({ ok: false, status: 401, headers: makeHeaders() }),
  });
  await env.run({ format: "html" });
  const poster = replays && replays["content-1"] && replays["content-1"].poster;
  assert.ok(poster, "the page has an interactive version");
  const source = Buffer.from(/data-source="([^"]+)"/.exec(poster)[1], "base64").toString("utf8");
  assert.match(source, /linked%20module/);
  assert.doesNotMatch(source, /\.\/chart\.js/);
});

test("a web page artifact whose linked copy is too large to run runs as written", async (t) => {
  let replays = null;
  const env = loadEnv(t, {
    url: `https://claude.ai/chat/${ID_A}`,
    includeReplay: true,
    coreOverrides: {
      hasContentCards: () => false,
      extractConversation: (document, extractionOptions) => {
        const conv = exporter.extractConversation(document, extractionOptions);
        conv.htmlTokens.items = [{
          type: "content", key: "content-1", runnable: true, name: "index.html", title: "Chart",
          text: "<!doctype html><p>Chart</p><script>fetch(\"./data.csv\");</script>",
          runText: `<!doctype html><p>Chart</p><script>const files = "${"x".repeat(2200000)}";</script>`,
        }];
        return conv;
      },
    },
    htmlRenderer: {
      serializeHtml: (conversation, options) => {
        replays = options.visualReplays;
        return { html: "<!doctype html><p>ok</p>", warnings: [...(conversation.warnings || [])] };
      },
    },
    fetchImpl: async () => ({ ok: false, status: 401, headers: makeHeaders() }),
  });
  await env.run({ format: "html" });
  const poster = replays && replays["content-1"] && replays["content-1"].poster;
  assert.ok(poster, "the page has an interactive version");
  const source = Buffer.from(/data-source="([^"]+)"/.exec(poster)[1], "base64").toString("utf8");
  assert.match(source, /fetch\("\.\/data\.csv"\)/);
});
