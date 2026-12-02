const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const exporter = require("../src/exporter-core.js");
const { JSDOM } = require("./dom-helpers.js");

// The ChatGPT and Claude layouts of 2026-10 (regular chats as well as ChatGPT
// temporary and Claude incognito chats). The fixtures copy the DOM shape of real
// captures with invented content.
const CHATGPT_URL = "https://chatgpt.com/c/layout-2026-10";
const CLAUDE_URL = "https://claude.ai/chat/layout-2026-10";
const exportedAt = "2026-01-01T00:00:00Z";
const THINKING_NOT_FOUND = /"Include thinking" is on, but no thinking/;
// Thinking is exported as a quote headed "Thinking" (2026-12).
const quotedThinking = (text) => ["> **Thinking**", ">", ...text.split("\n").map((line) => (line ? `> ${line}` : ">"))].join("\n");

function loadFixture(t, file, url) {
  const html = fs.readFileSync(path.join(__dirname, "fixtures", file), "utf8");
  const dom = new JSDOM(html, { url });
  t.after(() => dom.window.close());
  return dom.window.document;
}

function extract(document, url, options = {}) {
  return exporter.extractConversation(document, { title: document.title, url, ...options });
}

// The collector exports from clones of the listed turns; they must render
// exactly like the live page.
function assertSnapshotParity(document, url, options = {}) {
  const live = extract(document, url, options);
  const turns = exporter.listConversationTurns(document);
  assert.ok(turns.length > 0, "the snapshot path must have listed turns");
  const snapshots = turns.map((turn, seq) => ({
    role: turn.role, signature: turn.signature, clone: turn.node.cloneNode(true), seq,
  }));
  const snap = extract(document, url, { ...options, snapshots });
  assert.deepEqual(snap.messages, live.messages);
  assert.deepEqual(snap.warnings, live.warnings);
  assert.equal(exporter.serializeMarkdown(snap, { exportedAt }), exporter.serializeMarkdown(live, { exportedAt }));
  return live;
}

const CHATGPT_REPLY = [
  "The sync interval follows from the orbit period $T$. [Orbit Docs](https://example.com/orbit/sync)",
  "",
  "#### Period formula",
  "",
  "$$",
  "T = 2\\pi\\sqrt{\\frac{a^3}{\\mu}}",
  "$$",
  "",
  "$$",
  "a = 7000",
  "$$",
  "",
  "See the [Orbit Notes guide](https://example.com/orbit/guide).",
  "",
  "```bash",
  "orbit-notes sync --dry-run",
  "orbit-notes status",
  "```",
].join("\n");

test("ChatGPT 2026-10 layout: lists one turn per round, keyed by data-turn-key", (t) => {
  const document = loadFixture(t, "chatgpt-2026-10-sample.html", CHATGPT_URL);
  const turns = exporter.listConversationTurns(document);
  assert.deepEqual(
    turns.map((turn) => [turn.role, turn.signature]),
    [
      ["turn-pair", "pair:id:00000000-0000-4000-8000-000000000001"],
      ["turn-pair", "pair:id:00000000-0000-4000-8000-000000000003"],
    ],
  );
});

test("ChatGPT 2026-10 layout: exports prompts verbatim and replies without page chrome", (t) => {
  const document = loadFixture(t, "chatgpt-2026-10-sample.html", CHATGPT_URL);
  const conversation = assertSnapshotParity(document, CHATGPT_URL);

  assert.deepEqual(conversation.messages, [
    { role: "User", markdown: "Check the Orbit Notes sync math.\nKeep *asterisks* literal:\n  indented line" },
    { role: "Assistant", markdown: CHATGPT_REPLY },
    { role: "User", markdown: "Thanks. Summarize it." },
    { role: "Assistant", markdown: "Sync once per orbit:\n\n- retry three times\n- then wait" },
  ]);
  assert.deepEqual(conversation.warnings, []);
  const markdown = exporter.serializeMarkdown(conversation, { exportedAt });
  // Screen-reader labels, the Edit button's text, and the agent activity stay out.
  for (const chrome of ["You said", "ChatGPT said", "Edit", "Worked for", "Analyzed", "import math", "+1"]) {
    assert.ok(!markdown.includes(chrome), `export must not contain ${JSON.stringify(chrome)}`);
  }
});

test("ChatGPT 2026-10 layout: Include thinking adds expanded activity steps only", (t) => {
  const document = loadFixture(t, "chatgpt-2026-10-sample.html", CHATGPT_URL);
  const conversation = assertSnapshotParity(document, CHATGPT_URL, { includeThinking: true });

  const activity = [
    "Analyzed",
    "",
    "```python",
    "import math",
    "period = 2 * math.pi",
    "period",
    "```",
    "",
    "Result",
    "",
    "```",
    "6.283185307179586",
    "```",
  ].join("\n");
  assert.equal(conversation.messages[1].markdown, `${quotedThinking(activity)}\n\n${CHATGPT_REPLY}`);
  // Collapsed steps show only their header, which is not exported.
  assert.doesNotMatch(conversation.messages[1].markdown, /Worked for|Searched the web/);
  assert.equal(conversation.warnings.some((warning) => THINKING_NOT_FOUND.test(warning)), false);
});

test("ChatGPT 2026-10 layout: Include thinking with only collapsed steps says none was found", (t) => {
  const document = loadFixture(t, "chatgpt-2026-10-sample.html", CHATGPT_URL);
  const analyzed = [...document.querySelectorAll("[class*='group/activity-header']")]
    .find((header) => header.textContent.includes("Analyzed"));
  analyzed.parentElement.remove();

  const conversation = extract(document, CHATGPT_URL, { includeThinking: true });
  assert.equal(conversation.messages[1].markdown, CHATGPT_REPLY);
  assert.ok(conversation.warnings.some((warning) => THINKING_NOT_FOUND.test(warning)));
});

test("ChatGPT 2026-10 layout: content beside the reply body is kept", (t) => {
  const document = loadFixture(t, "chatgpt-2026-10-sample.html", CHATGPT_URL);
  const lastReply = [...document.querySelectorAll("[data-markdown-text-style]")].pop();
  lastReply.insertAdjacentHTML("afterend", `<img src="https://example.com/orbit.png" alt="Orbit diagram">`);
  const lastUnit = lastReply.closest("[data-chatgpt-search-unit-key]");
  lastUnit.insertAdjacentHTML(
    "afterend",
    `<div data-chatgpt-search-unit-key="fallback-turn-1:3:assistant"><img src="https://example.com/chart.png" alt="Chart"></div>`,
  );

  const conversation = assertSnapshotParity(document, CHATGPT_URL);
  assert.equal(
    conversation.messages[3].markdown,
    "Sync once per orbit:\n\n- retry three times\n- then wait\n\n" +
      "![Orbit diagram](https://example.com/orbit.png)\n\n![Chart](https://example.com/chart.png)",
  );
});

test("ChatGPT 2026-10 layout: an activity step inside a reply stays out unless thinking is on", (t) => {
  const step =
    `<div class="flex min-w-0 flex-col gap-2"><div class="group/activity-header relative inline-flex">` +
    `<span class="select-none">Thought</span></div><div data-markdown-text-style="assistant-message">` +
    `<p>Intermediate reasoning.</p></div></div>`;
  for (const insideUnit of [true, false]) {
    const document = loadFixture(t, "chatgpt-2026-10-sample.html", CHATGPT_URL);
    const lastReply = [...document.querySelectorAll("[data-markdown-text-style]")].pop();
    if (!insideUnit) {
      // Without reply units, only the Markdown bodies remain to choose from.
      for (const unit of document.querySelectorAll("[data-chatgpt-search-unit-key$=':assistant']")) {
        unit.removeAttribute("data-chatgpt-search-unit-key");
      }
    }
    lastReply.insertAdjacentHTML("beforebegin", step);

    const reply = "Sync once per orbit:\n\n- retry three times\n- then wait";
    assert.equal(assertSnapshotParity(document, CHATGPT_URL).messages[3].markdown, reply);
    const thinking = assertSnapshotParity(document, CHATGPT_URL, { includeThinking: true });
    assert.equal(thinking.messages[3].markdown, `${quotedThinking("Thought\n\nIntermediate reasoning.")}\n\n${reply}`);
  }
});

test("ChatGPT 2026-10 layout: the collector refreshes a round whose display flag or citation URL changes", async (t) => {
  const document = loadFixture(t, "chatgpt-2026-10-sample.html", CHATGPT_URL);
  const scroller = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 };
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: scroller });
  const display = document.querySelector("[data-math-display='true']");
  display.setAttribute("data-math-display", "false");
  const citation = document.querySelector("[data-testid='chatgpt-citation']");
  citation.setAttribute("href", "https://example.com/orbit/placeholder");

  let changed = false;
  const collected = await exporter.collectVirtualizedConversation({
    document,
    window: { innerHeight: 400, scrollTo(_left, top) { scroller.scrollTop = top; } },
    delayMs: 0,
    stableSteps: 2,
    // After the first capture pass: only attributes change, never the text.
    onProgress(info) {
      if (info.phase === "start" && !changed) {
        changed = true;
        display.setAttribute("data-math-display", "true");
        citation.setAttribute("href", "https://example.com/orbit/sync");
      }
    },
  });
  assert.ok(changed, "the mutation must have run during the scan");

  const conversation = extract(document, CHATGPT_URL, { snapshots: collected.snapshots });
  assert.equal(conversation.messages[1].markdown, CHATGPT_REPLY);
});

const CLAUDE_REPLY = [
  "Here is the retry plan.",
  "",
  "**Retry budget**",
  "",
  "Retry at most $3$ times. [Orbit Docs +2](https://example.com/orbit/retry)",
  "",
  "$$",
  "t_n = 2^n",
  "$$",
  "",
  "```python",
  "for attempt in range(3):",
  "    sync()",
  "```",
].join("\n");

test("Claude 2026-10 layout: lists one turn per transcript row, keyed by data-turn-key", (t) => {
  const document = loadFixture(t, "claude-2026-10-sample.html", CLAUDE_URL);
  const turns = exporter.listConversationTurns(document);
  assert.deepEqual(
    turns.map((turn) => turn.signature),
    [
      "pair:id:00000000-0000-4000-8000-000000000011",
      "pair:id:00000000-0000-4000-8000-000000000011-hub-reply",
      "pair:id:00000000-0000-4000-8000-000000000012",
      "pair:id:00000000-0000-4000-8000-000000000012-hub-reply",
    ],
  );
});

test("Claude 2026-10 layout: exports four messages without buttons, icons, or labels", (t) => {
  const document = loadFixture(t, "claude-2026-10-sample.html", CLAUDE_URL);
  const conversation = assertSnapshotParity(document, CLAUDE_URL);

  assert.deepEqual(conversation.messages, [
    { role: "User", markdown: "Plan the Orbit Notes retries.\nKeep *asterisks* literal." },
    { role: "Assistant", markdown: CLAUDE_REPLY },
    { role: "User", markdown: "Thanks." },
    { role: "Assistant", markdown: "You're welcome." },
  ]);
  assert.deepEqual(conversation.warnings, []);
  const markdown = exporter.serializeMarkdown(conversation, { exportedAt });
  assert.doesNotMatch(markdown, /[-]/, "icon-font glyphs must not leak");
  for (const chrome of ["You said", "Claude responded", "minutes ago", "Searched the web", "retry budget."]) {
    assert.ok(!markdown.includes(chrome), `export must not contain ${JSON.stringify(chrome)}`);
  }
});

test("Claude 2026-10 layout: Include thinking adds the status steps once each", (t) => {
  const document = loadFixture(t, "claude-2026-10-sample.html", CLAUDE_URL);
  const conversation = assertSnapshotParity(document, CLAUDE_URL, { includeThinking: true });

  const status = [
    "Searched the web, read 1 page",
    "",
    "Searched the web: orbit notes retry policy",
    "",
    "Read example.com: [https://example.com/orbit/retry](https://example.com/orbit/retry)",
    "",
    "Checking the retry budget.",
  ].join("\n");
  assert.equal(conversation.messages[1].markdown, `${quotedThinking(status)}\n\n${CLAUDE_REPLY}`);
  assert.equal(conversation.warnings.some((warning) => THINKING_NOT_FOUND.test(warning)), false);
});

test("Claude: Markdown inside an expanded status panel stays out unless thinking is on (live 2026-12)", (t) => {
  const withPanelProse = () => {
    const document = loadFixture(t, "claude-2026-10-sample.html", CLAUDE_URL);
    const status = document.querySelector("[data-cds='TurnStatus']");
    const panel = document.createElement("div");
    panel.setAttribute("data-cds-row-panel", "");
    panel.innerHTML =
      `<div class="pt-sm pb-xs"><div class="flex flex-col gap-xs"><p class="text-footnote text-secondary">Thought for 6s</p>` +
      `<div data-transcript-engine-root="" class="contents"><div data-cds="Prose" class="prose grid grid-cols-1">` +
      `<div data-alluvium="true" class="_blocks_sx7fr standard-markdown flex flex-col"><p dir="ltr">Weighing the retry plan.</p></div>` +
      `</div></div></div></div>`;
    status.appendChild(panel);
    return document;
  };

  const off = assertSnapshotParity(withPanelProse(), CLAUDE_URL);
  assert.equal(off.messages[1].markdown, CLAUDE_REPLY);

  const on = assertSnapshotParity(withPanelProse(), CLAUDE_URL, { includeThinking: true });
  assert.equal(on.messages[1].markdown.split("Weighing the retry plan.").length, 2, "the panel's prose appears exactly once");
  assert.ok(on.messages[1].markdown.endsWith(CLAUDE_REPLY));
});

test("Claude flat layout: an expanded status panel before the answer does not replace it", (t) => {
  const dom = new JSDOM(
    `<div data-testid="user-message"><p>Question</p></div>` +
      `<div data-testid="assistant-message" data-is-streaming="false">` +
      `<div data-cds="TurnStatus"><div data-cds-row-panel=""><div class="standard-markdown"><p>Thinking A</p></div></div></div>` +
      `<div class="standard-markdown"><p>Final answer</p></div></div>`,
    { url: CLAUDE_URL },
  );
  t.after(() => dom.window.close());

  const off = assertSnapshotParity(dom.window.document, CLAUDE_URL);
  assert.deepEqual(off.messages.map((m) => `${m.role}:${m.markdown}`), ["User:Question", "Assistant:Final answer"]);
  const on = assertSnapshotParity(dom.window.document, CLAUDE_URL, { includeThinking: true });
  assert.deepEqual(on.messages.map((m) => `${m.role}:${m.markdown}`), ["User:Question", `Assistant:${quotedThinking("Thinking A")}\n\nFinal answer`]);
});

test("Claude: with thinking on, a panel in a turn's second response root is kept", (t) => {
  const dom = new JSDOM(
    `<main><div data-testid="transcript-row" data-turn-key="k1-hub-reply">` +
      `<div data-is-streaming="false"><div class="standard-markdown"><p>First answer</p></div></div>` +
      `<div data-is-streaming="false"><div data-cds="TurnStatus"><div data-cds-row-panel=""><div class="standard-markdown"><p>Thinking B</p></div></div></div>` +
      `<div class="standard-markdown"><p>Second answer</p></div></div>` +
      `</div></main>`,
    { url: CLAUDE_URL },
  );
  t.after(() => dom.window.close());

  const on = assertSnapshotParity(dom.window.document, CLAUDE_URL, { includeThinking: true });
  assert.deepEqual(on.messages.map((m) => m.markdown), [`First answer\n\n${quotedThinking("Thinking B")}\n\nSecond answer`]);
  const off = assertSnapshotParity(dom.window.document, CLAUDE_URL);
  assert.deepEqual(off.messages.map((m) => m.markdown), ["First answer\n\nSecond answer"]);
});

test("Claude flat layout: message-control buttons are not messages", (t) => {
  const dom = new JSDOM(
    `<div data-testid="user-message"><p>Question</p></div>` +
      `<button data-testid="user-message-edit"><span>edit</span></button>` +
      `<button data-testid="user-message-retry">retry</button>` +
      `<div data-testid="assistant-message" data-is-streaming="false"><div class="standard-markdown"><p>Answer</p></div></div>`,
    { url: CLAUDE_URL },
  );
  t.after(() => dom.window.close());

  const conversation = extract(dom.window.document, CLAUDE_URL);
  assert.deepEqual(conversation.messages, [
    { role: "User", markdown: "Question" },
    { role: "Assistant", markdown: "Answer" },
  ]);
});
