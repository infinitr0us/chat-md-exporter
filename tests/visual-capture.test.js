// Pictures of visuals in the HTML export (step 3a, 2026-12): regressions from
// the Codex review of the first version.
const assert = require("node:assert/strict");
const test = require("node:test");

const exporter = require("../src/exporter-core.js");
const htmlExport = require("../src/html-export.js");
const { JSDOM } = require("./dom-helpers.js");
const { libraries } = require("./html-helpers.js");

const EXPORTED_AT = "2026-12-02T00:00:00.000Z";
const PNG = "data:image/png;base64,iVBORw0KGgo=";

// An inline drawing the exporter counts as a visual, titled by its label.
const chart = (label) =>
  `<svg role="img" aria-label="${label}" width="600" height="300"><text>a</text><text>b</text><rect></rect><rect></rect><rect></rect><rect></rect><rect></rect></svg>`;

function page(html, url) {
  const dom = new JSDOM(html, { url });
  const { document } = dom.window;
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: { scrollHeight: 400, clientHeight: 400, scrollTop: 0 } });
  return document;
}

function collect(document, captureVisual, extra = {}) {
  return exporter.collectVirtualizedConversation({
    document,
    window: { innerHeight: 400, scrollTo() {} },
    delayMs: 0,
    stableSteps: 2,
    captureVisual,
    ...extra,
  });
}

function render(document, url, collected, extra = {}) {
  const conversation = exporter.extractConversation(document, { url, snapshots: collected.snapshots, target: "html", ...extra });
  const { html, warnings } = htmlExport.serializeHtml(conversation, { exportedAt: EXPORTED_AT, visualImages: collected.pictures, ...libraries() });
  return { page: new JSDOM(html).window.document, warnings };
}

test("a visual inserted before a pictured one gets its own picture, not the other's", async () => {
  const url = "https://chatgpt.com/c/insert";
  const document = page(
    `<title>T</title><main><article data-message-author-role="user"><div class="whitespace-pre-wrap">q</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown prose"><p>Charts:</p><div id="slot"></div>${chart("Beta")}</div></article></main>`,
    url,
  );
  const shots = [];
  const collected = await collect(document, async (element) => {
    const label = element.getAttribute("aria-label");
    shots.push(label);
    return { dataUrl: PNG, width: 600, height: 300, shows: label };
  }, {
    onProgress: (info) => {
      if (info.phase === "visuals" && shots.includes("Beta") && document.getElementById("slot")) {
        // Once Beta's picture is kept, the page mounts another chart above it.
        document.getElementById("slot").outerHTML = chart("Alpha");
      }
    },
  });
  const byTitle = Object.fromEntries(Object.values(collected.pictures).map((picture) => [picture.title, picture.shows]));
  assert.deepEqual(byTitle, { Alpha: "Alpha", Beta: "Beta" }, `shots: ${shots.join(", ")}`);

  const { page: html } = render(document, url, collected);
  const boxes = [...html.querySelectorAll(".visual")];
  assert.deepEqual(boxes.map((box) => box.getAttribute("aria-label")), ["Alpha", "Beta"]);
  assert.equal(html.querySelectorAll(".visual-pictured").length, 2);
});

test("a picture is dropped when its turn was recycled for another message while it was taken", async () => {
  const url = "https://chatgpt.com/c/recycle";
  const document = page(
    `<title>T</title><main><article data-message-author-role="user"><div class="whitespace-pre-wrap">q</div></article>` +
      `<article data-message-author-role="assistant" class="reply"><div class="markdown prose"><p>First reply.</p>${chart("First")}</div></article></main>`,
    url,
  );
  const shown = [];
  const collected = await collect(document, async () => {
    shown.push(document.querySelector(".reply p").textContent);
    if (shown.length === 1) {
      // While the screenshot is taken, the reply's node starts showing another
      // message (a virtualizer reusing it); its chart looks the same.
      document.querySelector(".reply p").textContent = "A different message.";
    }
    return { dataUrl: PNG, width: 600, height: 300 };
  });
  // The picture taken across the change is dropped; the retry shows the
  // message the node now holds, which is also what its snapshot holds.
  assert.deepEqual(shown, ["First reply.", "A different message."]);
  assert.equal(Object.keys(collected.pictures).length, 1);
});

test("a picture whose description differs from its box is not shown there", () => {
  const url = "https://chatgpt.com/c/mismatch";
  const html = `<title>T</title><main><article data-message-author-role="assistant"><div class="markdown prose"><p>Chart:</p>` +
    chart("Growth").replace("<svg", '<svg data-chat-exporter-visual="v1-0"') + "</div></article></main>";
  const conversation = exporter.extractConversation(new JSDOM(html, { url }).window.document, { url, target: "html" });
  const shown = (picture) => {
    const { html: out } = htmlExport.serializeHtml(conversation, { exportedAt: EXPORTED_AT, visualImages: { "v1-0": picture }, ...libraries() });
    return new JSDOM(out).window.document.querySelectorAll(".visual-pictured").length;
  };
  assert.equal(shown({ dataUrl: PNG, width: 10, height: 10, title: "Growth", kind: "" }), 1);
  assert.equal(shown({ dataUrl: PNG, width: 10, height: 10, title: "Decline", kind: "" }), 0);
  // A picture without a description (not from the collector) is shown as before.
  assert.equal(shown({ dataUrl: PNG, width: 10, height: 10 }), 1);
});

test("a visual in a thinking panel is pictured only when thinking is exported", async () => {
  const url = "https://claude.ai/chat/thinking-visual";
  const body = `<title>T</title><main><div data-testid="user-message">Draw</div>
    <div data-testid="transcript-row" data-turn-key="r1"><div data-is-streaming="false">
      <div data-cds="TurnStatus"><div data-mcp-app-row><iframe title="Sketch: Working draft"></iframe></div></div>
      <div class="standard-markdown"><p>Answer</p></div>
    </div></div></main>`;
  for (const includeThinking of [false, true]) {
    const document = page(body, url);
    const shots = [];
    const collected = await collect(document, async (element) => {
      shots.push(element.querySelector("iframe").getAttribute("title"));
      return { dataUrl: PNG, width: 600, height: 300 };
    }, { includeThinking });
    assert.deepEqual(shots, includeThinking ? ["Sketch: Working draft"] : [], `includeThinking=${includeThinking}`);
    const { page: html } = render(document, url, collected, { includeThinking });
    assert.equal(html.querySelectorAll(".visual-pictured").length, includeThinking ? 1 : 0);
  }
});

test("the visuals at the top are pictured before the scan moves on", async () => {
  const url = "https://chatgpt.com/c/top";
  const document = page(
    `<title>T</title><main><article data-message-author-role="assistant"><div class="markdown prose"><p>Top:</p>${chart("Top")}</div></article></main>`,
    url,
  );
  let moved = 0;
  const win = { innerHeight: 400, scrollTo() { moved += 1; } };
  const events = [];
  await exporter.collectVirtualizedConversation({
    document,
    window: win,
    delayMs: 0,
    stableSteps: 2,
    topSettleMs: 50,
    maxTopMs: 200,
    captureVisual: async () => {
      events.push(`picture after ${moved} moves`);
      return { dataUrl: PNG, width: 600, height: 300 };
    },
    onProgress: (info) => {
      if (info.phase === "scroll") events.push("scroll pass");
    },
  });
  assert.equal(events[0].startsWith("picture"), true, events.join(" | "));
});

// ChatGPT file cards (review findings): only on ChatGPT, labelled by the
// message's role, with the file name kept literal.
const card = (name) =>
  `<div><span><button aria-label="Open preview of ${name}" type="button"></button><span><svg></svg><span><span title="${name}">${name}</span><span><span>Document</span><span data-markdown-copy="exclude">Open file</span></span></span></span></span></div>`;

function chatgptMarkdown(userHtml, assistantHtml, url = "https://chatgpt.com/c/cards", target) {
  const html = `<title>T</title><main><article data-message-author-role="user"><div class="whitespace-pre-wrap">${userHtml}</div></article>` +
    `<article data-message-author-role="assistant"><div class="markdown prose">${assistantHtml}</div></article></main>`;
  return exporter.extractConversation(new JSDOM(html, { url }).window.document, { url, ...(target ? { target } : {}) });
}

test("a ChatGPT file card keeps its name literal and is labelled by the message's role", () => {
  const conversation = chatgptMarkdown("Here:", `<p>Done.</p>${card("my__draft__v2.md")}<div class="whitespace-pre-wrap">${card("log_a_b.txt")}</div>`);
  const reply = conversation.messages[1].markdown;
  assert.match(reply, /\[Generated file: my\\_\\_draft\\_\\_v2\.md\]/, reply);
  assert.match(reply, /\[Generated file: log_a_b\.txt\]/, "a card inside pre-wrap text in a reply is still a generated file");
  assert.doesNotMatch(reply, /Attachment/);

  // An HTML prompt shows the name exactly.
  const html = chatgptMarkdown(`Notes ${card("report[2].pdf")}`, "<p>ok</p>", undefined, "html");
  const { html: out } = htmlExport.serializeHtml(html, { exportedAt: EXPORTED_AT, ...libraries() });
  assert.match(new JSDOM(out).window.document.body.textContent, /\[Attachment: report\[2\]\.pdf\]/);
});

test("a labelled button inside a paragraph is not a file card, and other sites have none", () => {
  const conversation = chatgptMarkdown(
    "q",
    `<p><button aria-label="Visit example.com"></button>See <span title="example.com">example.com</span> for the full list of supported formats and limits.</p>`,
  );
  assert.match(conversation.messages[1].markdown, /full list of supported formats/);
  assert.doesNotMatch(conversation.messages[1].markdown, /Generated file/);

  const url = "https://claude.ai/chat/cards";
  const claude = exporter.extractConversation(
    new JSDOM(`<title>T</title><main><div data-testid="user-message">q</div><div data-is-streaming="false"><div class="standard-markdown"><p>Done.</p>${card("notes.md")}</div></div></main>`, { url }).window.document,
    { url },
  );
  assert.doesNotMatch(claude.messages.map((message) => message.markdown).join("\n"), /Generated file|Attachment/);
});

// Gemini review 2026-12-02.
test("a file card whose label puts the name first (other languages) is still a card; one holding code is not", () => {
  const localized = card("notes.md").replace('aria-label="Open preview of notes.md"', 'aria-label="打开 notes.md 的预览"');
  const conversation = chatgptMarkdown("q", `<p>Done.</p>${localized}`);
  assert.match(conversation.messages[1].markdown, /\[Generated file: notes\.md\]/);
  assert.doesNotMatch(conversation.messages[1].markdown, /notes\.md文档|Document/);

  const withCode = `<div><button aria-label="Copy script.py"></button><span title="script.py">script.py</span><pre><code>print(1)</code></pre></div>`;
  const code = chatgptMarkdown("q", withCode);
  assert.match(code.messages[1].markdown, /print\(1\)/);
  assert.doesNotMatch(code.messages[1].markdown, /Generated file/);
});

test("a source chip drops its +N count element but keeps a name ending in +digits", () => {
  const chip = (inner) => `<p>See <a data-testid="chatgpt-citation" href="https://example.org/"><span>${inner}</span></a>.</p>`;
  assert.match(chatgptMarkdown("q", chip("<span>nips.cc</span><span>+1</span>")).messages[1].markdown, /\[nips\.cc\]\(https:\/\/example\.org\/\)/);
  assert.match(chatgptMarkdown("q", chip("<span>C++20</span>")).messages[1].markdown, /\[C\+\+20\]\(https:\/\/example\.org\/\)/);
});

// Codex re-check 2026-12-02.
test("two frames with the same title remounted in reverse order each keep their own picture", async () => {
  const url = "https://chatgpt.com/c/frames";
  const frame = (src) => `<iframe title="Sketch" src="${src}" width="600" height="300"></iframe>`;
  const document = page(
    `<title>T</title><main><article data-message-author-role="user"><div class="whitespace-pre-wrap">q</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown prose"><p>Apps:</p><div id="apps">${frame("https://a.example/")}${frame("https://b.example/")}</div></div></article></main>`,
    url,
  );
  const shots = [];
  const collected = await collect(document, async (element) => {
    shots.push(element.getAttribute("src"));
    return { dataUrl: PNG, width: 600, height: 300, shows: element.getAttribute("src") };
  }, {
    onProgress: (info) => {
      if (info.phase === "visuals" && shots.length === 2 && !document.getElementById("apps").dataset.swapped) {
        // New nodes, in the other order (a remount).
        const apps = document.getElementById("apps");
        apps.dataset.swapped = "1";
        apps.innerHTML = frame("https://b.example/") + frame("https://a.example/");
      }
    },
  });
  for (const element of document.querySelectorAll("#apps iframe")) {
    const key = element.getAttribute("data-chat-exporter-visual");
    assert.equal(collected.pictures[key].shows, element.getAttribute("src"), `key ${key}; shots ${shots.join(", ")}`);
  }
});

test("a paragraph that starts with a labelled button and a titled name keeps its sentence", () => {
  const html = `<p><button aria-label="Copy example.org"></button><span title="example.org">example.org</span> is deprecated.</p>`;
  assert.match(chatgptMarkdown("q", html).messages[1].markdown, /example\.org is deprecated\./);
  const div = `<div><button aria-label="Copy example.org"></button><span title="example.org">example.org</span> is deprecated.</div>`;
  assert.match(chatgptMarkdown("q", div).messages[1].markdown, /example\.org is deprecated\./);
});

test("a box whose title fell back to the generic one still shows its picture", () => {
  const url = "https://chatgpt.com/c/generic";
  const svg = chart("x").replace(' aria-label="x"', ' data-chat-exporter-visual="v1-0"');
  const html = `<title>T</title><main><article data-message-author-role="assistant"><div class="markdown prose"><p>Chart:</p>${svg}</div></article></main>`;
  const conversation = exporter.extractConversation(new JSDOM(html, { url }).window.document, { url, target: "html" });
  const { html: out } = htmlExport.serializeHtml(conversation, {
    exportedAt: EXPORTED_AT, visualImages: { "v1-0": { dataUrl: PNG, width: 10, height: 10, title: "Growth", kind: "" } }, ...libraries(),
  });
  assert.equal(new JSDOM(out).window.document.querySelectorAll(".visual-pictured").length, 1);
});

test("a frame beside a role-bearing reply's content is not pictured", async () => {
  const url = "https://chatgpt.com/c/aside";
  const document = page(
    `<title>T</title><main><article data-message-author-role="user"><div class="whitespace-pre-wrap">q</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown prose"><p>Reply.</p></div><aside><iframe title="Ad" width="600" height="300"></iframe></aside></article></main>`,
    url,
  );
  const shown = exporter.extractConversation(document, { url }).messages.map((message) => message.markdown).join("\n");
  assert.doesNotMatch(shown, /Visual: Ad/, "the export leaves the aside out");
  const shots = [];
  await collect(document, async (element) => {
    shots.push(element.getAttribute("title"));
    return { dataUrl: PNG, width: 600, height: 300 };
  });
  assert.deepEqual(shots, [], "so it is not pictured");
});

test("the scan keeps the reader's horizontal position", async () => {
  const url = "https://chatgpt.com/c/horizontal";
  const document = page(`<title>T</title><main><article data-message-author-role="assistant"><div class="markdown prose"><p>Text</p></div></article></main>`, url);
  const calls = [];
  await exporter.collectVirtualizedConversation({
    document,
    window: { innerHeight: 400, scrollX: 80, scrollTo: (x, y) => calls.push([x, y]) },
    delayMs: 0,
    stableSteps: 2,
    restorePosition: true,
  });
  assert.ok(calls.length > 0);
  assert.ok(calls.every(([x]) => x === 80), JSON.stringify(calls));
});

// Codex final review 2026-12-02.
test("a pictured app keeps its picture when its frame collapses to the tool row", async () => {
  const url = "https://claude.ai/chat/collapse";
  const document = page(
    `<title>T</title><main><div data-testid="user-message">Draw</div>
      <div data-testid="transcript-row" data-turn-key="r1"><div data-is-streaming="false">
        <div class="standard-markdown"><p>Here it is.</p></div>
        <div data-mcp-app-row id="app"><iframe title="Sketch: Load" src="https://app.example/load" width="600" height="300"></iframe></div>
      </div></div></main>`,
    url,
  );
  let collapsed = false;
  const collected = await collect(document, async () => ({ dataUrl: PNG, width: 600, height: 300 }), {
    onProgress: (info) => {
      if (info.phase === "visuals" && info.visualsPictured === 1 && !collapsed) {
        collapsed = true;
        document.getElementById("app").innerHTML = `<button data-testid="tool-cell-row"><div>Used Sketch: Load</div></button>`;
      }
    },
  });
  assert.ok(collapsed, "the frame collapsed after its picture");
  assert.equal(Object.keys(collected.pictures).length, 1);
  const { page: html } = render(document, url, collected);
  assert.equal(html.querySelectorAll(".visual-pictured").length, 1);
});
