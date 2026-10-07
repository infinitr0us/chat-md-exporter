// Regression tests for the scroll collector (review 2026-09-23, findings H3, H7,
// M10–M12) and the committed Claude fixture (M8, M13), exercised through the same
// collect → snapshot → extract path the content script uses.
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const exporter = require("../src/exporter-core.js");
const { JSDOM } = require("./dom-helpers.js");

// A document-level scroller that never moves content (everything is mounted).
function staticScroller(document, height = 1000) {
  const scroller = { scrollHeight: height, clientHeight: 400, scrollTop: 0 };
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: scroller });
  return scroller;
}

function collect(document, win, extra = {}) {
  return exporter.collectVirtualizedConversation({ document, window: win, delayMs: 0, stableSteps: 2, ...extra });
}

test("identical messages without stable ids are all kept (Claude 'continue' x3)", async () => {
  const turn = (html) => `<div data-test-render-count="1">${html}</div>`;
  const user = (text) => turn(`<div data-testid="user-message"><p class="whitespace-pre-wrap">${text}</p></div>`);
  const assistant = (text) =>
    turn(`<div data-is-streaming="false"><div class="font-claude-response"><div class="standard-markdown"><p>${text}</p></div></div></div>`);
  const dom = new JSDOM(
    `<main>${user("continue")}${assistant("Part one")}${user("continue")}${assistant("Part two")}${user("continue")}${assistant("Part three")}</main>`,
    { url: "https://claude.ai/chat/repeat" },
  );
  const document = dom.window.document;
  const scroller = staticScroller(document);
  const collected = await collect(document, { innerHeight: 400, scrollTo(_l, top) { scroller.scrollTop = top; } });
  const conversation = exporter.extractConversation(document, { url: "https://claude.ai/chat/repeat", snapshots: collected.snapshots });

  assert.deepEqual(
    conversation.messages.map((m) => `${m.role}:${m.markdown}`),
    ["User:continue", "Assistant:Part one", "User:continue", "Assistant:Part two", "User:continue", "Assistant:Part three"],
  );
  const markdown = exporter.serializeMarkdown(conversation, { exportedAt: "2026-01-01T00:00:00Z" });
  assert.match(markdown, /## Round 3/, "each repeated prompt starts its own round");
});

test("turns that load above earlier captures keep document order, and the top is re-requested until history settles", async () => {
  const pair = (id, q, a) =>
    `<div class="conversation-container" id="${id}"><user-query><div class="query-text"><p>${q}</p></div></user-query>` +
    `<model-response><message-content><div class="markdown"><p>${a}</p></div></message-content></model-response></div>`;
  const dom = new JSDOM(`<div id="history">${pair("t5", "Q5", "A5")}${pair("t6", "Q6", "A6")}</div>`, { url: "https://gemini.google.com/app/lazy" });
  const document = dom.window.document;
  const history = document.getElementById("history");
  const scroller = staticScroller(document, 800);
  // Like Gemini's infinite-scroller: each time the list is at the top, one older
  // page is prepended a little later and scroll anchoring moves scrollTop away.
  const pages = [pair("t3", "Q3", "A3") + pair("t4", "Q4", "A4"), pair("t1", "Q1", "A1") + pair("t2", "Q2", "A2")];
  let pending = null;
  const win = {
    innerHeight: 400,
    scrollTo(_left, top) {
      scroller.scrollTop = top;
      if (top === 0 && pages.length > 0 && !pending) {
        pending = setTimeout(() => {
          history.insertAdjacentHTML("afterbegin", pages.shift());
          scroller.scrollHeight += 400;
          scroller.scrollTop = 400;
          pending = null;
        }, 30);
      }
    },
  };

  const collected = await collect(document, win, { topSettleMs: 150 });
  const conversation = exporter.extractConversation(document, { url: "https://gemini.google.com/app/lazy", snapshots: collected.snapshots });

  assert.deepEqual(
    conversation.messages.map((m) => m.markdown),
    ["Q1", "A1", "Q2", "A2", "Q3", "A3", "Q4", "A4", "Q5", "A5", "Q6", "A6"],
  );
});

test("repeated prompts in non-overlapping virtualized windows stay separate and in order", async () => {
  // Each window replaces the previous one entirely: [continue, Part one], then
  // [continue, Part two], then [continue, Part three]. Equal text alone must not
  // merge the three prompts.
  const dom = new JSDOM(`<main id="list"></main>`, { url: "https://claude.ai/chat/windows" });
  const document = dom.window.document;
  const list = document.getElementById("list");
  const windows = ["Part one", "Part two", "Part three"].map(
    (answer) =>
      `<div data-test-render-count="1"><div data-testid="user-message"><p>continue</p></div></div>` +
      `<div data-test-render-count="1"><div data-is-streaming="false"><div class="font-claude-response"><div class="standard-markdown"><p>${answer}</p></div></div></div></div>`,
  );
  let scrollTop = 0;
  let mounted = -1;
  // Like a keyed virtual list: nodes are only replaced when the window changes.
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
    value: { get scrollHeight() { return 1200; }, clientHeight: 400, get scrollTop() { return scrollTop; }, set scrollTop(v) { scrollTop = v; mount(v); } },
  });
  const win = { innerHeight: 400, scrollTo(_l, top) { scrollTop = Math.min(top, 800); mount(scrollTop); } };
  const collected = await collect(document, win);
  const conversation = exporter.extractConversation(document, { url: "https://claude.ai/chat/windows", snapshots: collected.snapshots });

  assert.deepEqual(
    conversation.messages.map((m) => m.markdown),
    ["continue", "Part one", "continue", "Part two", "continue", "Part three"],
  );
});

test("rounds whose neighbours merely have equal text are not merged across windows", async () => {
  // Two non-overlapping windows [Q1, A1, continue, Done] and [Q2, A2, continue, Done]:
  // "continue" and "Done" repeat, so text-equal neighbours prove nothing.
  const turn = (html) => `<div data-test-render-count="1">${html}</div>`;
  const user = (text) => turn(`<div data-testid="user-message"><p>${text}</p></div>`);
  const answer = (text) =>
    turn(`<div data-is-streaming="false"><div class="font-claude-response"><div class="standard-markdown"><p>${text}</p></div></div></div>`);
  const windows = [
    user("Q1") + answer("A1") + user("continue") + answer("Done"),
    user("Q2") + answer("A2") + user("continue") + answer("Done"),
  ];
  const dom = new JSDOM(`<main id="list"></main>`, { url: "https://claude.ai/chat/rounds" });
  const document = dom.window.document;
  const list = document.getElementById("list");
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
  const conversation = exporter.extractConversation(document, { url: "https://claude.ai/chat/rounds", snapshots: collected.snapshots });

  assert.deepEqual(
    conversation.messages.map((m) => m.markdown),
    ["Q1", "A1", "continue", "Done", "Q2", "A2", "continue", "Done"],
  );
});

test("a turn remounted by a history prepend is anchored by its retained successor, not duplicated", async () => {
  // Claude-style text signatures. Capture [5,6]; then history is prepended as
  // [1,2,3,4,5',6]: turn 5 gets a new node while the node for 6 is retained.
  const turn = (text) => {
    const wrapper = `<div data-test-render-count="1"><div data-testid="user-message"><p>${text}</p></div></div>`;
    return wrapper;
  };
  const dom = new JSDOM(`<main id="list">${turn("five")}${turn("six")}</main>`, { url: "https://claude.ai/chat/prepend" });
  const document = dom.window.document;
  const list = document.getElementById("list");
  const scroller = staticScroller(document, 800);
  let prepended = false;
  const win = {
    innerHeight: 400,
    scrollTo(_left, top) {
      scroller.scrollTop = top;
      if (top > 0 && !prepended) {
        prepended = true;
        const six = list.children[1];
        list.innerHTML = ["one", "two", "three", "four", "five"].map(turn).join("");
        list.appendChild(six); // retained node
      }
    },
  };
  const collected = await collect(document, win);
  const conversation = exporter.extractConversation(document, { url: "https://claude.ai/chat/prepend", snapshots: collected.snapshots });

  assert.deepEqual(conversation.messages.map((m) => m.markdown), ["one", "two", "three", "four", "five", "six"]);
});

test("final ordering scales to tens of thousands of turns", () => {
  const { orderByPrecedence } = exporter.__internals;
  const count = 30000;
  const entries = Array.from({ length: count }, (_, index) => ({ index }));
  const successors = new Map();
  for (let index = 0; index + 1 < count; index += 1) {
    successors.set(entries[index], new Set([entries[index + 1]]));
  }
  // Heuristic order deliberately reversed: the constraints must win.
  const heuristic = entries.slice().reverse();
  const started = Date.now();
  const ordered = orderByPrecedence(heuristic, successors);
  const elapsed = Date.now() - started;

  assert.equal(ordered.length, count);
  assert.ok(ordered.every((entry, index) => entry.index === index));
  assert.ok(elapsed < 1000, `expected well under a second for ${count} turns, took ${elapsed} ms`);
});

test("a late history window never breaks an ordering observed earlier", async () => {
  // Stable ids; windows seen during the downward scan: [5,6] -> [1,2] -> [2,3,4,5,6].
  const pair = (id) =>
    `<div class="conversation-container" id="${id}"><user-query><div class="query-text"><p>${id}</p></div></user-query></div>`;
  const dom = new JSDOM(`<div id="history">${pair("t5")}${pair("t6")}</div>`, { url: "https://gemini.google.com/app/late" });
  const document = dom.window.document;
  const history = document.getElementById("history");
  const scroller = staticScroller(document, 1200);
  const later = [pair("t1") + pair("t2"), ["t2", "t3", "t4", "t5", "t6"].map(pair).join("")];
  const win = {
    innerHeight: 400,
    scrollTo(_left, top) {
      scroller.scrollTop = top;
      if (top > 0 && later.length > 0) {
        history.innerHTML = later.shift();
      }
    },
  };

  const collected = await collect(document, win);
  assert.deepEqual(
    collected.snapshots.map((s) => s.signature),
    ["pair:id:t1", "pair:id:t2", "pair:id:t3", "pair:id:t4", "pair:id:t5", "pair:id:t6"],
  );
});

test("a history loader in a wrapper above the row list keeps the wait open and is reported", async () => {
  const dom = new JSDOM(
    `<main><div role="progressbar"></div><section class="rows" id="rows"><div class="conversation-container" id="t9"><user-query><div class="query-text"><p>Q9</p></div></user-query></div></section></main>`,
    { url: "https://gemini.google.com/app/wrapper-loader" },
  );
  const document = dom.window.document;
  const scroller = staticScroller(document, 800);
  setTimeout(() => {
    document.getElementById("rows").insertAdjacentHTML(
      "afterbegin",
      `<div class="conversation-container" id="t1"><user-query><div class="query-text"><p>Q1</p></div></user-query></div>`,
    );
  }, 300);

  const collected = await collect(document, { innerHeight: 400, scrollTo(_l, top) { scroller.scrollTop = top; } }, { topSettleMs: 100, maxTopMs: 600 });
  assert.equal(collected.stats.historyIncomplete, true, "the loader never finished, so history is reported incomplete");
  assert.deepEqual(collected.snapshots.map((s) => s.signature), ["pair:id:t1", "pair:id:t9"], "the page that did arrive is captured, first");
});

test("older history pages that replace the mounted window are still placed first", async () => {
  // Gemini-shaped, but each older page *replaces* the window (no overlap), so
  // there is no known neighbour to anchor it — direction must decide.
  const pair = (id) =>
    `<div class="conversation-container" id="${id}"><user-query><div class="query-text"><p>${id}</p></div></user-query></div>`;
  const dom = new JSDOM(`<div id="history">${pair("t5")}${pair("t6")}</div>`, { url: "https://gemini.google.com/app/pages" });
  const document = dom.window.document;
  const history = document.getElementById("history");
  const scroller = staticScroller(document, 800);
  const pages = [pair("t3") + pair("t4"), pair("t1") + pair("t2")];
  let pending = null;
  let restored = false;
  const win = {
    innerHeight: 400,
    scrollTo(_left, top) {
      scroller.scrollTop = top;
      if (top === 0 && pages.length > 0 && !pending) {
        pending = setTimeout(() => {
          history.innerHTML = pages.shift();
          scroller.scrollTop = 400;
          pending = null;
        }, 30);
      } else if (top > 0 && pages.length === 0 && !restored) {
        // Scanning down again re-mounts the newest page.
        restored = true;
        history.innerHTML = pair("t5") + pair("t6");
      }
    },
  };

  const collected = await collect(document, win, { topSettleMs: 150 });
  assert.deepEqual(collected.snapshots.map((s) => s.signature), ["pair:id:t1", "pair:id:t2", "pair:id:t3", "pair:id:t4", "pair:id:t5", "pair:id:t6"]);
});

test("history that never finishes loading is reported instead of looking complete", async () => {
  const dom = new JSDOM(
    `<div id="history"><div role="progressbar"></div><div class="conversation-container" id="t9"><user-query><div class="query-text"><p>latest</p></div></user-query></div></div>`,
    { url: "https://gemini.google.com/app/stuck" },
  );
  const document = dom.window.document;
  const scroller = staticScroller(document, 800);
  const collected = await collect(document, { innerHeight: 400, scrollTo(_l, top) { scroller.scrollTop = top; } }, { topSettleMs: 100, maxTopMs: 400 });

  assert.equal(collected.stats.historyIncomplete, true);
  const conversation = exporter.extractConversation(document, {
    url: "https://gemini.google.com/app/stuck",
    snapshots: collected.snapshots,
    captureStats: collected.stats,
  });
  assert.ok(conversation.warnings.some((w) => /still loading/.test(w)));
});

test("a progress bar outside the conversation list does not hold the history wait open", async () => {
  const dom = new JSDOM(
    `<header><div role="progressbar"></div></header><main><div class="conversation-container" id="t1"><user-query><div class="query-text"><p>hi</p></div></user-query></div></main>`,
    { url: "https://gemini.google.com/app/header-bar" },
  );
  const document = dom.window.document;
  const scroller = staticScroller(document, 800);
  const started = Date.now();
  const collected = await collect(document, { innerHeight: 400, scrollTo(_l, top) { scroller.scrollTop = top; } }, { topSettleMs: 100, maxTopMs: 2000 });

  assert.equal(collected.stats.historyIncomplete, false);
  assert.ok(Date.now() - started < 1500, "settles promptly instead of waiting out the timeout");
});

test("a virtual list that recycles a node for another row does not overwrite the earlier row", async () => {
  const dom = new JSDOM(`<div class="ds-virtual-list-items"></div>`, { url: "https://chat.deepseek.com/a/chat/s/recycle" });
  const document = dom.window.document;
  const list = document.querySelector(".ds-virtual-list-items");
  const rows = ["Q0", "A0", "Q1", "A1", "Q2", "A2"];
  const slots = [0, 1].map(() => {
    const holder = document.createElement("div");
    const message = document.createElement("div");
    message.className = "ds-message";
    holder.appendChild(message);
    list.appendChild(holder);
    return { holder, message };
  });
  const fill = (top) => {
    const first = Math.min(rows.length - 2, Math.floor(top / 200));
    slots.forEach((slot, offset) => {
      const index = first + offset;
      slot.holder.setAttribute("data-virtual-list-item-key", String(index));
      slot.message.innerHTML = index % 2
        ? `<div class="ds-markdown ds-assistant-message-main-content"><p>${rows[index]}</p></div>`
        : `<div>${rows[index]}</div>`;
    });
  };
  let scrollTop = 0;
  fill(0);
  Object.defineProperty(document, "scrollingElement", {
    configurable: true,
    value: { get scrollHeight() { return 1200; }, clientHeight: 400, get scrollTop() { return scrollTop; }, set scrollTop(v) { scrollTop = v; fill(v); } },
  });
  const collected = await collect(document, { innerHeight: 400, scrollTo(_l, top) { scrollTop = Math.min(top, 1200); fill(scrollTop); } });
  const conversation = exporter.extractConversation(document, { url: "https://chat.deepseek.com/a/chat/s/recycle", snapshots: collected.snapshots });

  assert.deepEqual(conversation.messages.map((m) => m.markdown), rows);
});

test("a wrapper with an overflow class that does not actually scroll is not chosen as the scroller", async () => {
  const dom = new JSDOM(
    `<div id="real"><div id="fake" class="md:overflow-y-auto"><main><article data-message-author-role="user" data-message-id="1"><p>hi</p></article></main></div></div>`,
    { url: "https://chatgpt.com/c/scroller" },
  );
  const document = dom.window.document;
  const real = document.getElementById("real");
  const fake = document.getElementById("fake");
  Object.defineProperties(fake, { scrollHeight: { value: 300 }, clientHeight: { value: 300 } });
  Object.defineProperties(real, { scrollHeight: { value: 5000 }, clientHeight: { value: 400 } });
  let realTop = 0;
  let moved = false;
  Object.defineProperty(real, "scrollTop", { get() { return realTop; }, set(v) { realTop = v; if (v > 0) moved = true; } });
  const win = { innerHeight: 400, getComputedStyle: (node) => ({ overflowY: node === real ? "auto" : "visible" }), scrollTo() {} };

  await collect(document, win, { maxPasses: 5 });
  assert.equal(moved, true, "the element that really overflows must be scrolled");
});

test("a long, fully rendered conversation is scanned to the end without a truncation warning", async () => {
  const dom = new JSDOM(
    `<main><article data-message-author-role="user" data-message-id="1"><p>hi</p></article><article data-message-author-role="assistant" data-message-id="2"><p>long answer</p></article></main>`,
    { url: "https://chatgpt.com/c/long" },
  );
  const document = dom.window.document;
  const scroller = { scrollHeight: 150000, clientHeight: 900, scrollTop: 0 };
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: scroller });
  const collected = await collect(document, { innerHeight: 900, scrollTo(_l, top) { scroller.scrollTop = Math.min(top, 150000 - 900); } });

  assert.equal(collected.stats.truncated, false);
  assert.ok(collected.stats.passes > 80, `expected the budget to scale with height, got ${collected.stats.passes} passes`);
  const conversation = exporter.extractConversation(document, { url: "https://chatgpt.com/c/long", snapshots: collected.snapshots, captureStats: collected.stats });
  assert.ok(!conversation.warnings.some((w) => /may be incomplete/.test(w)));
});

test("integration: sanitized Claude fixture exports attachments, artifacts, structure, and repeated prompts", async () => {
  const url = "https://claude.ai/chat/sample";
  const html = fs.readFileSync(path.join(__dirname, "fixtures", "claude-sample.html"), "utf8");
  const dom = new JSDOM(html, { url });
  const document = dom.window.document;
  const scroller = staticScroller(document);
  const collected = await collect(document, { innerHeight: 400, scrollTo(_l, top) { scroller.scrollTop = top; } });
  const conversation = exporter.extractConversation(document, { url, title: document.title, snapshots: collected.snapshots });
  const live = exporter.extractConversation(document, { url, title: document.title });
  const markdown = exporter.serializeMarkdown(conversation, { exportedAt: "2026-01-01T00:00:00Z" });

  assert.deepEqual(conversation.messages, live.messages, "snapshot and live paths agree");
  assert.equal(conversation.title, "Orbit Notes Sync Plan");
  assert.deepEqual(conversation.messages.map((m) => m.role), ["User", "Assistant", "User", "Assistant", "User", "Assistant"]);

  const [prompt, answer] = conversation.messages;
  assert.equal(prompt.markdown, "[Attachment: orbit-spec.md]\n\nPlan the Orbit Notes sync design.\nKeep this config exactly:\n```yaml\nretries: 3\nflags:\n  - --dry-run\n```");
  assert.match(answer.markdown, /^#### Sync Plan$/m);
  assert.match(answer.markdown, /The tracker update is \$x_k = F x_\{k-1\}\$ on every tick\./);
  assert.match(answer.markdown, /^1\. Queue edits locally\n {3}- Persist them to IndexedDB\n2\. Push when the observer is back online$/m);
  assert.match(answer.markdown, /\n---\n/);
  assert.match(answer.markdown, /Literal markers stay literal: 2 \\\* 3, \\<div>, and snake_case_name\./);
  assert.match(answer.markdown, /^\| Queue<br>edits \| Alex Rivera \|$/m);
  assert.match(answer.markdown, /```bash\n# run a local dry sync\norbit-notes sync --dry-run\n```/);
  assert.doesNotMatch(answer.markdown, /^bash$/m, "the header language label is not repeated as text");
  assert.match(answer.markdown, /\[Artifact: Orbit sync plan \(Document · MD\)\]$/);
  assert.doesNotMatch(markdown, /You said|Claude responded|Weighed sync strategies|Download|Retry|\bCopy\b|\bEdit\b/);
  const fences = markdown.split("\n").filter((line) => /^\s*`{3,}/.test(line)).length;
  assert.equal(fences % 2, 0, "code fences must be balanced");

  dom.window.close();
});

// ChatGPT's thread (2026-10) is a flex-direction: column-reverse scroller:
// scrollTop is 0 at the bottom and negative above it. Read as a normal scroller,
// "scroll to 0" lands at the bottom and the scan never reaches the top or detects
// the end, so it spins until its pass budget runs out.
// Rounds of 400px in a 400px viewport; only the round in view is mounted, as in
// a virtualized list. The thread's direction can be flipped mid-scan, the way a
// responsive layout could switch to or from column-reverse.
function virtualThread(t, { reversed: startReversed = true, styled = true, rounds = 3, raw: startRaw = 0 } = {}) {
  const round = (i) =>
    `<div data-turn-key="key-${i}"><div data-chatgpt-search-unit-key="r${i}:0:user"><div data-user-message-bubble>Q${i}</div></div>` +
    `<div data-chatgpt-search-unit-key="r${i}:2:assistant"><div data-markdown-text-style="assistant-message"><p>A${i}</p></div></div></div>`;
  const dom = new JSDOM(`<main><div id="thread" class="overflow-y-auto flex"><div id="rows"></div></div></main>`, {
    url: "https://chatgpt.com/c/reversed",
  });
  t.after(() => dom.window.close());
  const document = dom.window.document;
  const thread = document.getElementById("thread");
  const rows = document.getElementById("rows");
  const range = rounds * 400 - 400;
  let reversed = startReversed;
  let raw = startRaw;
  let mounted = -1;
  const mount = () => {
    const index = Math.min(rounds - 1, Math.floor((raw + (reversed ? range : 0)) / 400));
    if (index !== mounted) {
      mounted = index;
      rows.innerHTML = round(index);
    }
  };
  // Chrome clamps a reversed scroller to [-range, 0] and a normal one to [0, range].
  const setRaw = (value) => {
    const target = Number(value) || 0;
    raw = reversed ? Math.min(0, Math.max(-range, target)) : Math.max(0, Math.min(range, target));
    mount();
  };
  Object.defineProperty(thread, "scrollHeight", { value: rounds * 400 });
  Object.defineProperty(thread, "clientHeight", { value: 400 });
  Object.defineProperty(thread, "scrollTop", { get: () => raw, set: setRaw });
  thread.scrollTo = ({ top }) => {
    thread.scrollTop = top;
  };
  setRaw(startRaw);
  const win = { innerHeight: 400, scrollTo() {} };
  if (styled) {
    win.getComputedStyle = (element) =>
      element === thread
        ? { display: "flex", flexDirection: reversed ? "column-reverse" : "column", overflowY: "auto" }
        : { display: "block", flexDirection: "row", overflowY: "visible" };
  }
  const flip = () => {
    reversed = !reversed;
    setRaw(raw);
  };
  const expected = Array.from({ length: rounds }, (_, i) => [`Q${i}`, `A${i}`]).flat();
  return { document, win, flip, expected, position: () => raw };
}

async function scanThread(document, win, extra = {}) {
  const collected = await collect(document, win, { restorePosition: true, ...extra });
  const conversation = exporter.extractConversation(document, { url: "https://chatgpt.com/c/reversed", snapshots: collected.snapshots });
  return { collected, markdown: conversation.messages.map((m) => m.markdown) };
}

for (const styled of [true, false]) {
  test(`a reversed (column-reverse) scroller is scanned from the top to the bottom (${styled ? "detected by style" : "detected by a negative scrollTop"})`, async (t) => {
    // Styled: the user is at the bottom (scrollTop 0). Unstyled: scrolled up a little.
    const thread = virtualThread(t, { styled, raw: styled ? 0 : -300 });
    const start = thread.position();
    const { collected, markdown } = await scanThread(thread.document, thread.win);

    assert.deepEqual(markdown, thread.expected);
    assert.equal(collected.stats.truncated, false, "the scan must reach the bottom");
    assert.equal(collected.stats.settled, true, "the scan must stop on its own, not at the pass budget");
    assert.ok(collected.stats.passes < 10, `expected a handful of passes, got ${collected.stats.passes}`);
    assert.equal(thread.position(), start, "the user's scroll position is restored");
  });
}

for (const startReversed of [true, false]) {
  test(`a scroller that switches ${startReversed ? "from" : "to"} column-reverse mid-scan is rescanned from the top`, async (t) => {
    const thread = virtualThread(t, { reversed: startReversed, rounds: 8, raw: startReversed ? -300 : 300 });
    let flipped = false;
    const { collected, markdown } = await scanThread(thread.document, thread.win, {
      onProgress(info) {
        if (info.phase === "scroll" && !flipped) {
          flipped = true;
          thread.flip();
        }
      },
    });

    assert.ok(flipped, "the direction must have changed during the scan");
    assert.deepEqual(markdown, thread.expected);
    assert.equal(collected.stats.truncated, false);
    assert.equal(collected.stats.settled, true);
  });
}
