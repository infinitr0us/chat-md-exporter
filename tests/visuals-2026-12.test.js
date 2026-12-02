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
  assert.equal(visible.markdown, "Plot:\n\n[Visual: Orbit plot]\n\n[Visual: Orbit sandbox (embedded page)]");
  assert.deepEqual(visible.warnings, [TWO_VISUALS]);

  const hidden = assistantMarkdown(
    t,
    `<p>Text only.</p><canvas width="70" height="70"></canvas><canvas aria-hidden="true"></canvas><iframe hidden title="Tracker"></iframe><iframe style="display: none" title="Analytics"></iframe>`,
  );
  assert.equal(hidden.markdown, "Text only.");
  assert.deepEqual(hidden.warnings, []);
});
