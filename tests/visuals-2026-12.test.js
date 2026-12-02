const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const exporter = require("../src/exporter-core.js");
const { JSDOM } = require("./dom-helpers.js");

// Inline visuals (2026-12): charts, diagrams and small apps that Claude, ChatGPT
// and Gemini draw inside a reply. Markdown cannot hold them, so each becomes a
// labelled placeholder and the export says so, instead of the visual vanishing or
// its labels leaking into the text. The fixtures copy the DOM shape of real pages
// with invented content.
const CLAUDE_URL = "https://claude.ai/chat/visuals-2026-12";
const CHATGPT_URL = "https://chatgpt.com/c/visuals-2026-12";
const GEMINI_URL = "https://gemini.google.com/app/visuals-2026-12";
const exportedAt = "2026-01-01T00:00:00Z";
const ONE_VISUAL =
  "1 inline visual (a chart, diagram or small app) was exported as a [Visual: ...] placeholder; Markdown cannot hold it.";
const TWO_VISUALS =
  "2 inline visuals (charts, diagrams or small apps) were exported as [Visual: ...] placeholders; Markdown cannot hold them.";

function loadFixture(t, file, url) {
  const html = fs.readFileSync(path.join(__dirname, "fixtures", file), "utf8");
  const dom = new JSDOM(html, { url });
  t.after(() => dom.window.close());
  return dom.window.document;
}

function loadHtml(t, body, url) {
  const dom = new JSDOM(`<!doctype html><html><head><title>Visuals</title></head><body>${body}</body></html>`, { url });
  t.after(() => dom.window.close());
  return dom.window.document;
}

function extract(document, url, options = {}) {
  return exporter.extractConversation(document, { title: document.title, url, ...options });
}

// The collector exports from clones of the listed turns; they must render
// exactly like the live page.
function assertSnapshotParity(document, url) {
  const live = extract(document, url);
  const turns = exporter.listConversationTurns(document);
  assert.ok(turns.length > 0, "the snapshot path must have listed turns");
  const snapshots = turns.map((turn, seq) => ({
    role: turn.role, signature: turn.signature, clone: turn.node.cloneNode(true), seq,
  }));
  const snap = extract(document, url, { snapshots });
  assert.deepEqual(snap.messages, live.messages);
  assert.deepEqual(snap.warnings, live.warnings);
  return live;
}

function assertAbsent(markdown, fragments) {
  for (const fragment of fragments) {
    assert.ok(!markdown.includes(fragment), `export must not contain ${JSON.stringify(fragment)}`);
  }
}

const CLAUDE_REPLY_1 = [
  "Here is the backlog chart.",
  "",
  "[Visual: Orbit notes sync backlog (visualize)]",
  "",
  "The backlog peaks on day 3 and clears by day 6.",
].join("\n");

const CLAUDE_REPLY_2 = [
  "Drawing it now.",
  "",
  "[Visual: Draw Diagram (Excalidraw)]",
  "",
  "The diagram shows the fetch, merge and push stages.",
].join("\n");

test("Claude visuals: an MCP App row becomes a placeholder between the reply's segments", (t) => {
  const document = loadFixture(t, "claude-visuals-2026-12-sample.html", CLAUDE_URL);
  const conversation = assertSnapshotParity(document, CLAUDE_URL);

  assert.deepEqual(conversation.messages, [
    { role: "User", markdown: "Chart the Orbit Notes sync backlog." },
    { role: "Assistant", markdown: CLAUDE_REPLY_1 },
    { role: "User", markdown: "Sketch the sync pipeline." },
    { role: "Assistant", markdown: CLAUDE_REPLY_2 },
  ]);
  assert.deepEqual(conversation.warnings, [TWO_VISUALS]);
  // The app's toolbar, tool row and status steps stay out.
  assertAbsent(exporter.serializeMarkdown(conversation, { exportedAt }), [
    "show_widget", "View request/response", "Close fullscreen", "Used Excalidraw", "Pick a chart type",
  ]);
});

test("Claude visuals: a frame that appears after the first scan pass still names the visual", async (t) => {
  const document = loadFixture(t, "claude-visuals-2026-12-sample.html", CLAUDE_URL);
  const scroller = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 };
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: scroller });
  // The frame mounts after the reply's text has settled, so the text alone would
  // keep the first, frameless copy of the row.
  const frame = document.querySelector("[data-mcp-app-row] iframe");
  const slot = frame.parentElement;
  frame.remove();

  let mounted = false;
  const collected = await exporter.collectVirtualizedConversation({
    document,
    window: { innerHeight: 400, scrollTo(_left, top) { scroller.scrollTop = top; } },
    delayMs: 0,
    stableSteps: 2,
    onProgress(info) {
      if (info.phase === "start" && !mounted) {
        mounted = true;
        slot.appendChild(frame);
      }
    },
  });
  assert.ok(mounted, "the frame must have mounted during the scan");

  const conversation = extract(document, CLAUDE_URL, { snapshots: collected.snapshots });
  assert.equal(conversation.messages[1].markdown, CLAUDE_REPLY_1);
});

const CHATGPT_REPLY = [
  "The orbit area follows from its radius.",
  "",
  "[Visual: Circle area (interactive module)]",
  "",
  "$$",
  "A = \\pi r^2",
  "$$",
  "",
  "$A=\\pi(\\text{5.00})^2=\\text{78.54}$",
  "",
  "r = 5.00 is the orbit radius. Double r gives 4× area.",
  "",
  "The backlog over the first week:",
  "",
  "[Visual: Orbit Notes sync backlog (chart)]",
  "",
  "Pending notes per day, first week.",
  "",
  "Counts reset at midnight UTC.",
  "",
  "Both settle within a week.",
].join("\n");

test("ChatGPT visuals: a learning module and a chart keep their text but not their controls", (t) => {
  const document = loadFixture(t, "chatgpt-visuals-2026-12-sample.html", CHATGPT_URL);
  const conversation = assertSnapshotParity(document, CHATGPT_URL);

  assert.deepEqual(conversation.messages, [
    { role: "User", markdown: "Show the orbit area and the sync backlog." },
    { role: "Assistant", markdown: CHATGPT_REPLY },
  ]);
  assert.deepEqual(conversation.warnings, [TWO_VISUALS]);
  // Slider labels, the drawing's text, axis ticks, legend, the screen-reader data
  // list and the widget buttons stay out.
  assertAbsent(exporter.serializeMarkdown(conversation, { exportedAt }), [
    "Give feedback", "Orbit radius slider", "r value", "Day 1", "250", "PendingSynced", "Synced 40",
  ]);
});

test("Gemini visuals: a Canvas app preview becomes a placeholder without its toolbar", (t) => {
  const document = loadFixture(t, "gemini-visuals-2026-12-sample.html", GEMINI_URL);
  const conversation = assertSnapshotParity(document, GEMINI_URL);

  assert.deepEqual(conversation.messages, [
    { role: "User", markdown: "Build an Orbit Notes planner I can click through." },
    {
      role: "Assistant",
      markdown: [
        "I will build the planner as a small web app.",
        "",
        "[Visual: Orbit Notes Planner (Canvas app)]",
        "",
        "Open it full screen to drag notes between days.",
      ].join("\n"),
    },
  ]);
  assert.deepEqual(conversation.warnings, [ONE_VISUAL]);
  // The toggle and export menu labels stay out of the reply.
  assertAbsent(conversation.messages[1].markdown, ["Code", "Preview", "Export"]);
});

function assistantMarkdown(t, inner) {
  const document = loadHtml(
    t,
    `<div data-message-author-role="user"><div class="whitespace-pre-wrap">Draw it.</div></div>
     <div data-message-author-role="assistant"><div class="markdown prose">${inner}</div></div>`,
    "https://chatgpt.com/c/generic-visuals",
  );
  const conversation = extract(document, "https://chatgpt.com/c/generic-visuals");
  return { markdown: conversation.messages[1].markdown, warnings: conversation.warnings };
}

test("Generic visuals: an SVG that draws text is a visual; icons and their titles stay out", (t) => {
  const chart = assistantMarkdown(
    t,
    `<p>Before.</p><svg width="400" height="200"><title>Revenue by quarter</title><rect x="1" y="1" width="9" height="9"/><text x="1" y="20">Q1</text><text x="9" y="20">120</text></svg><p>After.</p>`,
  );
  assert.equal(chart.markdown, "Before.\n\n[Visual: Revenue by quarter]\n\nAfter.");
  assert.deepEqual(chart.warnings, [ONE_VISUAL]);

  const icons = assistantMarkdown(
    t,
    `<p>Saved <svg width="16" height="16"><title>Checkmark</title><path d="M0 0L9 9"/></svg> and <svg aria-hidden="true"><text>junk</text></svg> done.</p>`,
  );
  assert.equal(icons.markdown, "Saved and done.");
  assert.deepEqual(icons.warnings, []);

  const named = assistantMarkdown(
    t,
    `<p>Sketch:</p><svg role="img" aria-label="Orbit sketch"><circle r="1"/><circle r="2"/><line x2="1"/><line x2="2"/><path d="M0 0"/></svg>`,
  );
  assert.equal(named.markdown, "Sketch:\n\n[Visual: Orbit sketch]");
});

test("Generic visuals: a large canvas and a visible frame are visuals; small or hidden ones are not", (t) => {
  const visible = assistantMarkdown(
    t,
    `<p>Plot:</p><canvas width="600" height="300" aria-label="Orbit plot"></canvas><iframe title="Orbit sandbox" src="https://example.com/embed"></iframe>`,
  );
  // Drawings are phrasing content: adjacent ones share a paragraph, one space apart.
  assert.equal(visible.markdown, "Plot:\n\n[Visual: Orbit plot] [Visual: Orbit sandbox (embedded page)]");
  assert.deepEqual(visible.warnings, [TWO_VISUALS]);

  const hidden = assistantMarkdown(
    t,
    `<p>Text only.</p><canvas width="70" height="70"></canvas><canvas aria-hidden="true"></canvas><iframe hidden title="Tracker"></iframe><iframe style="display: none" title="Analytics"></iframe>`,
  );
  assert.equal(hidden.markdown, "Text only.");
  assert.deepEqual(hidden.warnings, []);
});

// Regressions found by the Codex and Gemini reviews of the first version.

function claudeExport(t, body, options = {}) {
  const url = "https://claude.ai/chat/review-regressions";
  const document = loadHtml(t, body, url);
  return extract(document, url, options);
}

test("Review: a hidden frame in an empty Claude wrapper does not hide the real turns", (t) => {
  const conversation = claudeExport(
    t,
    `<div data-testid="turn"><div data-is-streaming="false"><iframe hidden title="Loader"></iframe></div></div>
     <div data-testid="user-message">Question</div><div data-is-streaming="false"><p>Answer</p></div>`,
  );
  assert.deepEqual(conversation.messages, [
    { role: "User", markdown: "Question" },
    { role: "Assistant", markdown: "Answer" },
  ]);
  assert.deepEqual(conversation.warnings, []);
});

test("Review: a Claude app row keeps the reply's prose around it, and stays out of thinking panels", (t) => {
  // Without .standard-markdown segments the reply falls back to its root.
  const unwrapped = claudeExport(
    t,
    `<div data-testid="transcript-row" data-turn-key="r1"><div data-is-streaming="false">
       <p>Before.</p><div data-mcp-app-row><iframe title="Sketch: Load"></iframe></div><p>After.</p>
     </div></div>`,
  );
  assert.equal(unwrapped.messages[0].markdown, "Before.\n\n[Visual: Load (Sketch)]\n\nAfter.");

  const panel = `<div data-testid="transcript-row" data-turn-key="r2"><div data-is-streaming="false">
       <div data-cds="TurnStatus"><div data-mcp-app-row><iframe title="Sketch: Working draft"></iframe></div></div>
       <div class="standard-markdown"><p>Answer</p></div>
     </div></div>`;
  const off = claudeExport(t, panel);
  assert.equal(off.messages[0].markdown, "Answer");
  assert.deepEqual(off.warnings, []);
  const on = claudeExport(t, panel, { includeThinking: true });
  // The panel's visual is part of the thinking quote (2026-12).
  assert.equal(on.messages[0].markdown, "> **Thinking**\n>\n> [Visual: Working draft (Sketch)]\n\nAnswer");

  // A status badge after the tool row's label stays out of the title.
  const badge = claudeExport(
    t,
    `<div data-testid="transcript-row" data-turn-key="r3"><div data-is-streaming="false">
       <div class="standard-markdown"><p>Drawing.</p></div>
       <div data-mcp-app-row><button data-testid="tool-cell-row"><div><img alt="" src="https://example.com/icon.png"></div><div>Used Excalidraw: Draw Diagram</div><span>Done</span></button></div>
     </div></div>`,
  );
  assert.equal(badge.messages[0].markdown, "Drawing.\n\n[Visual: Draw Diagram (Excalidraw)]");

  // A connector without a favicon shows its initial before the label.
  const initial = claudeExport(
    t,
    `<div data-testid="transcript-row" data-turn-key="r4"><div data-is-streaming="false">
       <div class="standard-markdown"><p>Drawing.</p></div>
       <div data-mcp-app-row><button data-testid="tool-cell-row"><div><div><span dir="auto">E</span></div><div>Used Excalidraw: Draw Diagram</div></div></button></div>
     </div></div>`,
  );
  assert.equal(initial.messages[0].markdown, "Drawing.\n\n[Visual: Draw Diagram (Excalidraw)]");
});

test("Review: an inline drawing keeps its link, emphasis and sentence intact", (t) => {
  const inline = assistantMarkdown(
    t,
    `<p><a href="https://example.org/plot">View <svg width="200" height="100"><title>Load</title><text>50</text></svg> now</a> and <strong>see<svg width="200" height="100"><text>9</text></svg>it</strong>.</p>`,
  );
  assert.equal(inline.markdown, "[View \\[Visual: Load\\] now](https://example.org/plot) and **see [Visual: drawing] it**.");
  assert.deepEqual(inline.warnings, [TWO_VISUALS]);
});

test("Review: a visual's title is one line of literal text", (t) => {
  const titled = assistantMarkdown(t, `<iframe title="Cost **before** &lt;input&gt;&#10;# Draft"></iframe><h2>Actual heading</h2>`);
  assert.equal(titled.markdown, "[Visual: Cost \\*\\*before\\*\\* \\<input> # Draft (embedded page)]\n\n#### Actual heading");
});

test("Review: only the feedback button right after a learning module is removed", (t) => {
  const module = assistantMarkdown(
    t,
    `<div data-conversation-component="learning" data-conversation-learning-type="AREA"></div><div><button data-slot="popover-trigger">Give feedback</button></div>
     <p>Source: <a data-slot="popover-trigger" href="https://example.org/paper">Study</a>.</p>`,
  );
  assert.equal(module.markdown, "[Visual: Area (interactive module)]\n\nSource: [Study](https://example.org/paper).");
});

test("Review: a learning module's formula is recovered, inline in a table, flattened with a notice", (t) => {
  const direct = assistantMarkdown(
    t,
    `<div data-conversation-component="learning" data-conversation-learning-type="AREA"><span role="math"><math><semantics><mi>r</mi><annotation encoding="application/x-tex">r^2</annotation></semantics></math></span></div>`,
  );
  assert.equal(direct.markdown, "[Visual: Area (interactive module)]\n\n$$\nr^2\n$$");

  const cell = assistantMarkdown(
    t,
    `<table><tr><th>Visual</th></tr><tr><td><div data-conversation-component="learning" data-conversation-learning-type="AREA"><span role="math" aria-label="x^2"></span><span data-learning-block-caption-line="">Area</span></div></td></tr></table>`,
  );
  assert.equal(cell.markdown, "| Visual |\n| --- |\n| [Visual: Area (interactive module)]<br>$x^2$<br>Area |");

  const sourceless = assistantMarkdown(
    t,
    `<div data-conversation-component="learning" data-conversation-learning-type="AREA"><span role="math"><span class="katex">πr²</span></span></div>`,
  );
  assert.equal(sourceless.markdown, "[Visual: Area (interactive module)]\n\nπr²");
  assert.ok(sourceless.warnings.some((warning) => /without an embedded TeX source/.test(warning)));
});

test("Review: MathJax SVG keeps its readable title; icon-only links keep their name", (t) => {
  const mathjax = assistantMarkdown(
    t,
    `<p>Area: <span class="MathJax_SVG"><svg role="img"><title>x squared</title><use href="#x"/></svg></span>.</p>`,
  );
  assert.equal(mathjax.markdown, "Area: x squared.");
  assert.deepEqual(mathjax.warnings, []);

  const link = assistantMarkdown(
    t,
    `<p>File: <a href="https://example.org/report" aria-label="Download report"><svg width="16" height="16" role="img"><title>Download report</title><path d="M0 0h8"/></svg></a></p>`,
  );
  assert.equal(link.markdown, "File: [Download report](https://example.org/report)");

  // A skipped icon does not move the line on: a following "#" is still escaped.
  const lineStart = assistantMarkdown(t, `<p><svg width="16" height="16"><title>Check</title><path d="M0 0"/></svg># not a heading</p>`);
  assert.equal(lineStart.markdown, "\\# not a heading");
});

test("Review: charts named by size, aria-labelledby or their section; canvas fallback kept", (t) => {
  const polyline = assistantMarkdown(
    t,
    `<p>Trend:</p><svg role="img" aria-label="Six week trend" width="480" height="160"><polyline points="0,12 80,8 160,9"/></svg>`,
  );
  assert.equal(polyline.markdown, "Trend:\n\n[Visual: Six week trend]");

  const labelled = assistantMarkdown(
    t,
    `<p id="chart-name">Weekly backlog</p><svg role="img" aria-labelledby="chart-name" width="400" height="200"><text>Mon</text></svg>`,
  );
  assert.equal(labelled.markdown, "Weekly backlog\n\n[Visual: Weekly backlog]");

  const canvas = assistantMarkdown(
    t,
    `<canvas width="600" height="300" aria-label="Trend"><p><a href="https://example.org/table.csv">Download the data</a></p></canvas>`,
  );
  assert.equal(canvas.markdown, "[Visual: Trend]\n\n[Download the data](https://example.org/table.csv)");

  const headerless = assistantMarkdown(
    t,
    `<div data-chart-content-reference="0"><section><div><div role="img" aria-label="Latency chart"><span>p95</span><svg><text>500</text></svg></div></div><p>Milliseconds.</p></section></div>`,
  );
  assert.equal(headerless.markdown, "[Visual: Latency (chart)]\n\nMilliseconds.");

  const named = assistantMarkdown(
    t,
    `<div data-chart-content-reference="0"><section aria-labelledby="t1"><div><svg width="16" height="16"><path d="M0 0"/></svg><div id="t1">Quarterly revenue</div><p>USD millions</p></div></section></div>`,
  );
  assert.equal(named.markdown, "[Visual: Quarterly revenue (chart)]\n\nUSD millions");
});

test("Review: hidden, tiny and CSS-sized drawings and frames are not visuals", (t) => {
  const hidden = assistantMarkdown(
    t,
    `<p>Answer</p><div hidden><iframe title="Preview"></iframe></div><iframe style="visibility:hidden" title="Loader"></iframe>
     <canvas hidden aria-label="Working copy"></canvas><canvas width="128" height="128" style="width:16px;height:16px"></canvas>
     <iframe width="0" height="0" title="Pixel"></iframe><iframe style="width:0px;height:0px" title="CssZero"></iframe>
     <iframe style="width: 0; height: 0" title="Unitless"></iframe>
     <svg width="24" height="24"><circle r="10"/><text>YL</text></svg>`,
  );
  assert.equal(hidden.markdown, "Answer");
  assert.deepEqual(hidden.warnings, []);
});

test("Review: a reply that is only a visual still exports, with its count", (t) => {
  const canvasOnly = assistantMarkdown(t, `<canvas width="400" height="200" aria-label="Load"></canvas>`);
  assert.equal(canvasOnly.markdown, "[Visual: Load]");
  assert.deepEqual(canvasOnly.warnings, [ONE_VISUAL]);
});

test("Review: the collector refreshes a turn whose untitled frame mounts late", async (t) => {
  const url = "https://chatgpt.com/c/late-frame";
  const document = loadHtml(
    t,
    `<div data-message-author-role="user" data-message-id="m1"><div class="whitespace-pre-wrap">Plot it.</div></div>
     <div data-message-author-role="assistant" data-message-id="m2"><div class="markdown prose"><p>Result</p><div id="slot"></div></div></div>`,
    url,
  );
  const scroller = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 };
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: scroller });
  let mounted = false;
  const collected = await exporter.collectVirtualizedConversation({
    document,
    window: { innerHeight: 400, scrollTo(_left, top) { scroller.scrollTop = top; } },
    delayMs: 0,
    stableSteps: 2,
    onProgress(info) {
      if (info.phase === "start" && !mounted) {
        mounted = true;
        document.getElementById("slot").appendChild(document.createElement("iframe"));
      }
    },
  });
  assert.ok(mounted, "the frame must have mounted during the scan");
  const conversation = extract(document, url, { snapshots: collected.snapshots });
  assert.equal(conversation.messages[1].markdown, "Result\n\n[Visual: embedded content (embedded page)]");
  assert.deepEqual(conversation.warnings, [ONE_VISUAL]);
});

test("Review: the collector refreshes a turn whose frame is unhidden by its wrapper", async (t) => {
  const url = "https://chatgpt.com/c/unhidden-frame";
  const document = loadHtml(
    t,
    `<div data-message-author-role="user" data-message-id="m1"><div class="whitespace-pre-wrap">Plot it.</div></div>
     <div data-message-author-role="assistant" data-message-id="m2"><div class="markdown prose"><p>Result</p><div id="wrap" hidden><iframe title="Final"></iframe></div></div></div>`,
    url,
  );
  const scroller = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 };
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: scroller });
  let shown = false;
  const collected = await exporter.collectVirtualizedConversation({
    document,
    window: { innerHeight: 400, scrollTo(_left, top) { scroller.scrollTop = top; } },
    delayMs: 0,
    stableSteps: 2,
    onProgress(info) {
      if (info.phase === "start" && !shown) {
        shown = true;
        document.getElementById("wrap").removeAttribute("hidden");
      }
    },
  });
  assert.ok(shown, "the wrapper must have been unhidden during the scan");
  const conversation = extract(document, url, { snapshots: collected.snapshots });
  assert.equal(conversation.messages[1].markdown, "Result\n\n[Visual: Final (embedded page)]");
});
