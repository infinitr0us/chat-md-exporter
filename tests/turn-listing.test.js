const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const exporter = require("../src/exporter-core.js");
const { JSDOM } = require("./dom-helpers.js");

const urls = {
  chatgpt: "https://chatgpt.com/c/turns",
  claude: "https://claude.ai/chat/turns",
  kimi: "https://www.kimi.com/chat/turns",
  deepseek: "https://chat.deepseek.com/a/chat/s/turns",
  gemini: "https://gemini.google.com/app/turns",
};
const exportedAt = "2026-01-01T00:00:00Z";
const image = `<img src="https://example.com/cat.png" alt="cat">`;
const imageMarkdown = "![cat](https://example.com/cat.png)";

function documentFor(t, html, site = "chatgpt") {
  const dom = new JSDOM(html, { url: urls[site] });
  t.after(() => dom.window.close());
  return dom.window.document;
}

function assertParity(document, options = {}, expected) {
  const live = exporter.extractConversation(document, options);
  if (expected) assert.deepEqual(live.messages, expected);
  const turns = exporter.listConversationTurns(document);
  // Empty snapshots would silently exercise the live path a second time.
  assert.ok(turns.length > 0, "the snapshot path must have listed turns");
  const snapshots = turns.map((turn, seq) => ({
    role: turn.role, signature: turn.signature, clone: turn.node.cloneNode(true), seq,
  }));
  const snap = exporter.extractConversation(document, { ...options, snapshots });
  assert.deepEqual(snap.messages, live.messages);
  assert.deepEqual(snap.warnings, live.warnings);
  assert.equal(exporter.serializeMarkdown(snap, { exportedAt }), exporter.serializeMarkdown(live, { exportedAt }));
  return turns;
}

for (const { name, site, html, expected } of [
  {
    name: "Claude lists a streaming reply without a turn wrapper",
    site: "claude",
    html: `<div data-testid="user-message">Question one</div><div data-is-streaming="false"><p>Answer one</p></div>`,
    expected: [{ role: "User", markdown: "Question one" }, { role: "Assistant", markdown: "Answer one" }],
  },
  {
    name: "Claude lists human and model message ids without turn wrappers",
    site: "claude",
    html: `<div data-testid="human-message">Hi there</div><div data-testid="model-message"><p>Hello back</p></div>`,
    expected: [{ role: "User", markdown: "Hi there" }, { role: "Assistant", markdown: "Hello back" }],
  },
  {
    name: "ChatGPT lists nested role nodes only once",
    site: "chatgpt",
    html: `<div data-message-author-role="assistant" data-message-id="outer"><div data-message-author-role="assistant" data-message-id="inner"><p>Only once</p></div></div>`,
    expected: [{ role: "Assistant", markdown: "Only once" }],
  },
  {
    name: "ChatGPT lists articles when role attributes are absent",
    site: "chatgpt",
    html: `<article data-testid="conversation-turn-1" data-author="user"><p>Q</p></article><article data-testid="conversation-turn-2" data-author="assistant"><p>A</p></article>`,
    expected: [{ role: "User", markdown: "Q" }, { role: "Assistant", markdown: "A" }],
  },
  {
    name: "ChatGPT lists an image-only user message without an id",
    site: "chatgpt",
    html: `<div data-message-author-role="user">${image}</div><div data-message-author-role="assistant"><p>A cat.</p></div>`,
    expected: [{ role: "User", markdown: imageMarkdown }, { role: "Assistant", markdown: "A cat." }],
  },
]) {
  test(name, (t) => {
    const document = documentFor(t, html, site);
    for (const includeThinking of [false, true]) {
      const turns = assertParity(document, { includeThinking }, expected);
      assert.equal(turns.length, expected.length);
    }
  });
}

const fixturesDir = path.join(__dirname, "fixtures");
for (const filename of fs.readdirSync(fixturesDir).filter((name) => name.endsWith(".html")).sort()) {
  for (const includeThinking of [false, true]) {
    test(`fixture ${filename} has live and snapshot parity with thinking=${includeThinking}`, (t) => {
      const site = filename.split("-")[0];
      assert.ok(urls[site], `fixture ${filename} needs a site URL`);
      const document = documentFor(t, fs.readFileSync(path.join(fixturesDir, filename), "utf8"), site);
      assertParity(document, { includeThinking });
    });
  }
}

test("Claude fallback candidates keep document order, dedupe containers, and render no action toolbar", (t) => {
  const document = documentFor(t,
    `<div data-testid="user-message">Q</div>` +
      `<div data-is-streaming="false"><div class="font-claude-response"><div data-testid="assistant-message"><p>A</p></div></div></div>` +
      `<div data-testid="message-actions"><button>Copy</button></div>` +
      `<div data-testid="user-message">Next</div><div data-testid="model-message"><p>Next answer</p></div>`,
    "claude",
  );
  assertParity(document, {}, [
    { role: "User", markdown: "Q" }, { role: "Assistant", markdown: "A" },
    { role: "User", markdown: "Next" }, { role: "Assistant", markdown: "Next answer" },
  ]);
});

test("listed unknown roles and non-conversation roles survive shared refinement", (t) => {
  const document = documentFor(t,
    `<div data-message-author-role="system">Rules</div><div data-message-author-role="">Q</div>` +
      `<div data-message-author-role="">A</div><div data-message-author-role="tool">Result</div>`,
  );
  assertParity(document, {}, [
    { role: "System", markdown: "Rules" }, { role: "User", markdown: "Q" },
    { role: "Assistant", markdown: "A" }, { role: "Tool", markdown: "Result" },
  ]);
});

test("textless signatures depend on image content and keep the collector text marker", (t) => {
  const document = documentFor(t,
    [image, image, `<img src="https://example.com/dog.png" alt="cat">`, `<img src="https://example.com/cat.png" alt="kitten">`]
      .map((html) => `<div data-message-author-role="user">${html}</div>`).join(""),
  );
  const turns = exporter.listConversationTurns(document);
  assert.equal(turns.length, 4);
  for (const turn of turns) assert.match(turn.signature, /^msg:t:/);
  assert.equal(turns[0].signature, turns[1].signature, "equal image content has an equal content signature");
  assert.notEqual(turns[0].signature, turns[2].signature, "image source contributes to the signature");
  assert.notEqual(turns[0].signature, turns[3].signature, "image alt text contributes to the signature");
  assertParity(document);
});

for (const [site, html] of [
  ["chatgpt", `<img data-message-author-role="user" data-src="https://example.com/cat.png" alt="cat">`],
  ["claude", `<div data-test-render-count="1"><div data-testid="user-message">${image}</div></div>`],
  ["claude", `<div data-testid="user-message">${image}</div>`],
  ["kimi", `<div class="chat-content-item-user"><div class="user-content">${image}</div></div>`],
  ["deepseek", `<div class="ds-message">${image}</div>`],
  ["gemini", `<div class="conversation-container"><user-query><div class="query-text">${image}</div></user-query></div>`],
]) {
  test(`${site} keeps a textless turn without an id: ${html.split(">")[0]}>`, (t) => {
    const document = documentFor(t, html, site);
    const turns = assertParity(document, {}, [{ role: "User", markdown: imageMarkdown }]);
    assert.equal(turns.length, 1);
    assert.match(turns[0].signature, /:t:/);
  });
}

test("textless math source keeps a content signature while empty turns are dropped", (t) => {
  const document = documentFor(t,
    `<div data-message-author-role="assistant"></div>` +
      `<div data-message-author-role="assistant"><span data-math="x^2"></span></div>`,
  );
  const turns = assertParity(document, {}, [{ role: "Assistant", markdown: "$x^2$" }]);
  assert.equal(turns.length, 1);
  assert.match(turns[0].signature, /:t:/);
});

// Reuse the lightweight collector setup from collector.test.js without changing
// that regression suite or importing its registered tests into this file.
function staticScroller(document, height = 1000) {
  const scroller = { scrollHeight: height, clientHeight: 400, scrollTop: 0 };
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: scroller });
  return scroller;
}

function collect(document, win, extra = {}) {
  return exporter.collectVirtualizedConversation({ document, window: win, delayMs: 0, stableSteps: 2, ...extra });
}

test("the collector keeps equal image-only turns mounted together", async (t) => {
  const document = documentFor(t, `<main>${`<div data-message-author-role="user">${image}</div>`.repeat(2)}</main>`);
  const scroller = staticScroller(document);
  const collected = await collect(document, { innerHeight: 400, scrollTo(_l, top) { scroller.scrollTop = top; } });
  assert.equal(collected.snapshots.length, 2);
  assert.match(collected.snapshots[0].signature, /:t:/);
  assert.equal(collected.snapshots[0].signature, collected.snapshots[1].signature);
  assert.deepEqual(exporter.extractConversation(document, { snapshots: collected.snapshots }).messages, [
    { role: "User", markdown: imageMarkdown }, { role: "User", markdown: imageMarkdown },
  ]);
});

test("the collector keeps equal image-only turns in non-overlapping windows", async (t) => {
  const document = documentFor(t, `<main id="list"></main>`);
  const list = document.getElementById("list");
  const windows = ["First answer", "Second answer"].map((answer) =>
    `<div data-message-author-role="user">${image}</div><div data-message-author-role="assistant"><p>${answer}</p></div>`,
  );
  let scrollTop = 0;
  let mounted = -1;
  const mount = (top) => {
    const index = Math.min(windows.length - 1, Math.floor(top / 400));
    if (index !== mounted) {
      mounted = index;
      list.innerHTML = windows[index];
    }
  };
  mount(0);
  Object.defineProperty(document, "scrollingElement", {
    configurable: true,
    value: { get scrollHeight() { return 800; }, clientHeight: 400, get scrollTop() { return scrollTop; }, set scrollTop(v) { scrollTop = v; mount(v); } },
  });
  const collected = await collect(document, { innerHeight: 400, scrollTo(_l, top) { scrollTop = Math.min(top, 400); mount(scrollTop); } });
  assert.equal(collected.snapshots.length, 4);
  assert.match(collected.snapshots[0].signature, /:t:/);
  assert.equal(collected.snapshots[0].signature, collected.snapshots[2].signature);
  assert.deepEqual(exporter.extractConversation(document, { snapshots: collected.snapshots }).messages, [
    { role: "User", markdown: imageMarkdown }, { role: "Assistant", markdown: "First answer" },
    { role: "User", markdown: imageMarkdown }, { role: "Assistant", markdown: "Second answer" },
  ]);
});

test("an empty Claude wrapper does not hide the flat layout's messages", (t) => {
  const document = documentFor(t,
    `<div data-testid="turn"></div>` +
      `<div data-testid="user-message">Question</div><div data-is-streaming="false"><p>Answer</p></div>`,
    "claude",
  );
  assertParity(document, {}, [{ role: "User", markdown: "Question" }, { role: "Assistant", markdown: "Answer" }]);
});

test("a ChatGPT wrapper without an id is listed under the id of the one message inside it", (t) => {
  const document = documentFor(t,
    `<div data-message-author-role="assistant">` +
      `<div data-message-author-role="assistant" data-message-id="a1"><p>First answer</p></div></div>`,
  );
  const turns = assertParity(document, {}, [{ role: "Assistant", markdown: "First answer" }]);
  assert.deepEqual(turns.map((turn) => turn.signature), ["msg:id:a1"]);
});

test("the collector keeps two messages an id-less ChatGPT wrapper shows in turn", async (t) => {
  const document = documentFor(t, `<main><div data-message-author-role="assistant"></div></main>`);
  // No id attribute: stableSignature would read it as the message id.
  const wrapper = document.querySelector("main > div");
  let scrollTop = 0;
  const show = (top) => {
    const id = top < 400 ? "a1" : "a2";
    const inner = wrapper.firstElementChild;
    if (!inner || inner.getAttribute("data-message-id") !== id) {
      wrapper.innerHTML = `<div data-message-author-role="assistant" data-message-id="${id}"><p>Answer ${id}</p></div>`;
    }
  };
  show(0);
  Object.defineProperty(document, "scrollingElement", {
    configurable: true,
    value: { scrollHeight: 800, clientHeight: 400, get scrollTop() { return scrollTop; }, set scrollTop(v) { scrollTop = v; show(v); } },
  });
  const collected = await collect(document, { innerHeight: 400, scrollTo(_l, top) { scrollTop = Math.min(top, 400); show(scrollTop); } });
  assert.deepEqual(
    exporter.extractConversation(document, { snapshots: collected.snapshots }).messages.map((message) => message.markdown),
    ["Answer a1", "Answer a2"],
  );
});

test("the collector refreshes a turn whose root image changes source", async (t) => {
  const document = documentFor(t,
    `<main><img id="pic" data-message-author-role="user" src="https://example.com/preview.png" alt="pic"></main>`,
  );
  const scroller = staticScroller(document);
  let calls = 0;
  const collected = await collect(document, {
    innerHeight: 400,
    scrollTo(_l, top) {
      scroller.scrollTop = top;
      calls += 1;
      if (calls === 2) document.getElementById("pic").setAttribute("src", "https://example.com/final.png");
    },
  });
  assert.deepEqual(exporter.extractConversation(document, { snapshots: collected.snapshots }).messages, [
    { role: "User", markdown: "![pic](https://example.com/final.png)" },
  ]);
});

test("a Claude wrapper whose message node is empty does not hide the flat layout's messages", (t) => {
  const document = documentFor(t,
    `<div data-testid="turn"><div data-is-streaming="true"></div></div>` +
      `<div data-testid="user-message">Question</div><div data-is-streaming="false"><p>Answer</p></div>`,
    "claude",
  );
  assertParity(document, {}, [{ role: "User", markdown: "Question" }, { role: "Assistant", markdown: "Answer" }]);
});

test("a ChatGPT wrapper whose nested role nodes repeat one id is listed under that id", (t) => {
  const document = documentFor(t,
    `<div data-message-author-role="assistant"><div data-message-author-role="assistant" data-message-id="a1">` +
      `<div data-message-author-role="assistant" data-message-id="a1"><p>First answer</p></div></div></div>`,
  );
  const turns = assertParity(document, {}, [{ role: "Assistant", markdown: "First answer" }]);
  assert.deepEqual(turns.map((turn) => turn.signature), ["msg:id:a1"]);
});

test("the collector refreshes a turn whose image title changes", async (t) => {
  const document = documentFor(t,
    `<main><div data-message-author-role="user" data-message-id="u">` +
      `<img id="pic" src="https://example.com/cat.png" alt="cat" title="preview"></div></main>`,
  );
  const scroller = staticScroller(document);
  let calls = 0;
  const collected = await collect(document, {
    innerHeight: 400,
    scrollTo(_l, top) {
      scroller.scrollTop = top;
      calls += 1;
      if (calls === 2) document.getElementById("pic").setAttribute("title", "final");
    },
  });
  assert.deepEqual(exporter.extractConversation(document, { snapshots: collected.snapshots }).messages, [
    { role: "User", markdown: `![cat](https://example.com/cat.png "final")` },
  ]);
});
