const assert = require("node:assert/strict");
const test = require("node:test");

const exporter = require("../src/exporter-core.js");
const siteContent = require("../src/site-content.js");
const htmlExport = require("../src/html-export.js");
const { libraries } = require("./html-helpers.js");
const { JSDOM } = require("./dom-helpers.js");

// Content the page only shows as a card (2026-12): Claude's artifacts and the
// files a reply made, ChatGPT's generated files and map widgets, Gemini's
// Canvas documents, and the images of the HTML export. The fixtures copy the
// DOM and data shapes of real pages (captured 2026-12-03) with invented
// "Orbit Notes" content; no real conversation data.

const CLAUDE_URL = "https://claude.ai/chat/00000000-0000-4000-8000-0000000000c1";
const CHATGPT_URL = "https://chatgpt.com/c/00000000-0000-4000-8000-0000000000c2";
const GEMINI_URL = "https://gemini.google.com/app/0000000000c3";

function load(t, html, url) {
  const dom = new JSDOM(`<!doctype html><html><head><title>Content</title></head><body>${html}</body></html>`, { url });
  t.after(() => dom.window.close());
  return dom.window.document;
}

function extract(document, url, options = {}) {
  return exporter.extractConversation(document, { title: document.title, url, ...options });
}

function render(conversation, options = {}) {
  return htmlExport.serializeHtml(conversation, { ...libraries(), exportedAt: "2026-01-01T00:00:00Z", ...options });
}

// ------------------------------------------------------------- site data

test("ChatGPT: the sandbox files a reply linked, on the branch the page shows, not those in code examples", () => {
  const data = {
    current_node: "a2",
    mapping: {
      root: { parent: null, message: null },
      u1: { parent: "root", message: { id: "u1", author: { role: "user" }, content: { parts: ["Hi, please make the notes file."] } } },
      a1: {
        parent: "u1",
        message: {
          id: "a1",
          author: { role: "assistant" },
          content: {
            parts: [
              "Here it is: [Download the notes](sandbox:/mnt/data/orbit%20notes.md) and [the table](<sandbox:/mnt/data/table.csv>).\n\n" +
                "```md\n[example](sandbox:/mnt/data/not-real.txt)\n```\n\nAgain: [same](sandbox:/mnt/data/orbit%20notes.md)",
            ],
          },
        },
      },
      a1x: { parent: "u1", message: { id: "a1x", author: { role: "assistant" }, content: { parts: ["[old](sandbox:/mnt/data/old.md)"] } } },
      a2: { parent: "a1", message: { id: "a2", author: { role: "assistant" }, content: { parts: ["No files."] } } },
    },
  };
  assert.deepEqual(siteContent.chatGptSandboxFiles(data), [
    { messageId: "a1", path: "/mnt/data/orbit notes.md", name: "orbit notes.md" },
    { messageId: "a1", path: "/mnt/data/table.csv", name: "table.csv" },
  ]);
});

test("ChatGPT: a map widget's places, with braces in a name kept out of the JSON scan", () => {
  const widget = { map_widget_v2: { points: [
    { name: "Orbit Café {north}", address: "1 Example Street", icon: "☕", id: "p1" },
    { name: "Orbit Hall", address: "2 Example Road", icon: "📍", id: "p2" },
    "not a point",
  ], carousel: [] } };
  const data = {
    current_node: "a1",
    mapping: {
      a1: { parent: null, message: { id: "a1", author: { role: "assistant" }, content: { parts: [`Places:\n\ngenui${JSON.stringify(widget)}\n\nDone.`] } } },
    },
  };
  // As stored (live 2026-12-03): set apart by private-use characters.
  const stored = {
    current_node: "a1",
    mapping: {
      a1: { parent: null, message: { id: "a1", author: { role: "assistant" }, content: { parts: [`Places:\n\ngenui${JSON.stringify(widget)}\n\nDone.`] } } },
    },
  };
  assert.deepEqual(siteContent.chatGptMaps(stored), siteContent.chatGptMaps(data));
  assert.deepEqual(siteContent.chatGptMaps(data), [{
    messageId: "a1",
    points: [
      { name: "Orbit Café {north}", address: "1 Example Street", icon: "☕" },
      { name: "Orbit Hall", address: "2 Example Road", icon: "📍" },
    ],
  }]);
});

// The conversation's messages as one branch: each reply's prompt (its parent)
// is added when the fixture leaves it out, after the previous message.
function claudeData(messages, leaf) {
  const all = [];
  const ids = new Set(messages.map((message) => message.uuid));
  for (const message of messages) {
    if (message.parent_message_uuid && !ids.has(message.parent_message_uuid)) {
      const previous = all.length > 0 ? all[all.length - 1].uuid : null;
      all.push({ uuid: message.parent_message_uuid, sender: "human", parent_message_uuid: previous, content: [] });
      ids.add(message.parent_message_uuid);
    }
    all.push(message);
  }
  return { current_leaf_message_uuid: leaf || all[all.length - 1].uuid, chat_messages: all };
}

const use = (id, name, input) => ({ type: "tool_use", id, name, input });
const result = (id, content, extra = {}) => ({ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: content }], ...extra });

test("Claude: a file's versions follow its writes and edits, each as the reply that showed it left it", () => {
  const path = "/mnt/user-data/outputs/orbit-notes-examples.csv";
  const data = claudeData([
    { uuid: "p1", sender: "human", parent_message_uuid: null, content: [] },
    { uuid: "r1", sender: "assistant", parent_message_uuid: "p1", content: [
      use("t1", "create_file", { path, file_text: "name,kind\nmoon,note\n" }),
      result("t1", "File created"),
      use("t2", "present_files", { filepaths: [path] }),
      result("t2", "ok"),
    ] },
    { uuid: "p2", sender: "human", parent_message_uuid: "r1", content: [] },
    { uuid: "r2", sender: "assistant", parent_message_uuid: "p2", content: [
      use("t3", "str_replace", { path, old_str: "moon", new_str: "sun" }),
      result("t3", "ok"),
      // A failed call changes nothing.
      use("t4", "str_replace", { path, old_str: "sun", new_str: "star" }),
      result("t4", "error", { is_error: true }),
      use("t5", "present_files", { filepaths: [path] }),
      result("t5", "ok"),
    ] },
  ]);
  const versions = siteContent.claudeVersions(data);
  assert.deepEqual(versions.map((entry) => [entry.turnKey, entry.kind, entry.name, entry.language, entry.text]), [
    ["p1", "file", "orbit-notes-examples.csv", "csv", "name,kind\nmoon,note\n"],
    ["p2", "file", "orbit-notes-examples.csv", "csv", "name,kind\nsun,note\n"],
  ]);
});

test("Claude: an edit that does not apply leaves the file unknown instead of wrong", () => {
  const path = "/mnt/user-data/outputs/a.md";
  const data = claudeData([
    { uuid: "r1", sender: "assistant", parent_message_uuid: "p1", content: [
      use("t1", "Write", { file_path: path, content: "# A\n" }),
      result("t1", "ok"),
      use("t2", "Edit", { file_path: path, old_string: "missing", new_string: "x" }),
      result("t2", "ok"),
      use("t3", "SendUserFile", { files: [{ path }] }),
      result("t3", "ok"),
    ] },
  ]);
  assert.equal(siteContent.claudeVersions(data)[0].text, null);
});

test("Claude: a web page artifact is the index.html its publish_files call published", () => {
  const data = claudeData([
    { uuid: "r1", sender: "assistant", parent_message_uuid: "p1", content: [
      use("t1", "create_file", { path: "/tmp/todo/index.html", file_text: "<h1>To-do</h1>" }),
      result("t1", "ok"),
      use("t2", "mcp__claude-artifacts__publish_files", { title: "Orbit Notes To-do", files: [{ path: "/tmp/todo/index.html", as: "index.html" }] }),
      result("t2", '{"slug":"00000000-0000-4000-8000-0000000000a1","url":"https://claude.ai/code/artifact/00000000-0000-4000-8000-0000000000a1"} Published.'),
    ] },
    { uuid: "r2", sender: "assistant", parent_message_uuid: "p2", content: [
      use("t3", "mcp__claude-artifacts__publish_files", { slug: "00000000-0000-4000-8000-0000000000a1", mode: "patch", files: [{ as: "style.css", content: "h1{}" }] }),
      result("t3", "{}"),
    ] },
  ]);
  const versions = siteContent.claudeVersions(data);
  assert.equal(versions.length, 2);
  for (const entry of versions) {
    assert.equal(entry.kind, "page");
    assert.equal(entry.id, "00000000-0000-4000-8000-0000000000a1");
    assert.equal(entry.title, "Orbit Notes To-do");
    assert.equal(entry.text, "<h1>To-do</h1>", "a patch keeps the page's other files");
  }
});

test("Claude: a Claude Docs document is rebuilt from its skeleton and the edits that filled it", () => {
  const artifact = "00000000-0000-4000-8000-0000000000d1";
  const data = claudeData([
    { uuid: "r1", sender: "assistant", parent_message_uuid: "p1", content: [
      use("t1", "mcp__Claude_Docs__batch", { container: { kind: "project", create: { name: "Orbit Notes Project Brief", doc: {
        blocks: { asof: { type: "date", value: "2026-12-03" }, me: { type: "mention", user: "me" }, s1: { type: "pending", intent: "Overview" }, s2: { type: "pending", intent: "Goals" } },
        markdown: "# Orbit Notes Project Brief\n\n<?claude block asof?> · <?claude block me?>\n\n<?claude block s1?>\n\n<?claude block s2?>",
      } } }, batch: [] }),
      result("t1", JSON.stringify({ acks: [{ id: "node-1", session: "s9", keys: { s1: [".3"], s2: [".4"] },
        xml: "<doc><h1 id='.1'>Orbit Notes Project Brief</h1><p id='.2'>2026-12-03</p><pending id='.3'/><pending id='.4'/></doc>" }] })),
      use("t2", "mcp__claude_ai_Claude_Docs__update", { container: { kind: "project", id: artifact }, ref: { object: "node", id: "node-1" }, payload: { ops: [
        { op: "replace", target: { kind: "blocks", ids: ["s9.3"] }, with: { as: "markdown", from: { content: "## Overview\n\nOrbit Notes keeps notes in orbit.\n\n- one\n- two" } } },
        { op: "replace", target: { kind: "blocks", ids: ["s9.4"] }, with: { as: "markdown", from: { content: "## Goals\n\nShip it." } } },
      ] } }),
      result("t2", JSON.stringify({ session: "s10", xml: "<doc><h2 id='.1'>Overview</h2><p id='.2'>x</p><ul id='.3'><li>one</li><li>two</li></ul></doc><doc><h2 id='.4'>Goals</h2><p id='.5'>y</p></doc>" })),
    ] },
    { uuid: "r2", sender: "assistant", parent_message_uuid: "p2", content: [
      use("t3", "mcp__claude_ai_Claude_Docs__update", { container: { kind: "project", id: artifact }, payload: { ops: [
        { op: "insert", side: "after", target: { kind: "blocks", ids: ["s10.5"] }, source: { as: "markdown", from: { content: "Then grow it." } } },
        { op: "delete", target: { kind: "blocks", ids: ["s10.2"] } },
      ] } }),
      result("t3", JSON.stringify({ session: "s11", xml: "<doc><p id='.1'>Then grow it.</p></doc><doc></doc>" })),
    ] },
    { uuid: "r3", sender: "assistant", parent_message_uuid: "p3", content: [
      // A suggestion is not followed: later versions are left to the link.
      use("t4", "mcp__claude_ai_Claude_Docs__update", { container: { kind: "project", id: artifact }, payload: { suggest: true, ops: [] } }),
      result("t4", JSON.stringify({ session: "s12", xml: "<doc></doc>" })),
    ] },
  ]);
  const versions = siteContent.claudeVersions(data);
  assert.deepEqual(versions.map((entry) => [entry.turnKey, entry.kind, entry.id, entry.title]), [
    ["p1", "document", artifact, "Orbit Notes Project Brief"],
    ["p2", "document", artifact, "Orbit Notes Project Brief"],
    ["p3", "document", artifact, "Orbit Notes Project Brief"],
  ]);
  assert.equal(versions[0].text, "# Orbit Notes Project Brief\n\n2026-12-03\n\n## Overview\n\nOrbit Notes keeps notes in orbit.\n\n- one\n- two\n\n## Goals\n\nShip it.");
  assert.equal(versions[1].text, "# Orbit Notes Project Brief\n\n2026-12-03\n\n## Overview\n\n- one\n- two\n\n## Goals\n\nShip it.\n\nThen grow it.");
  assert.equal(versions[2].text, null);
});

test("Markdown blocks: a list stays one block, headings and fenced code stand apart", () => {
  const { splitMarkdownBlocks } = siteContent.__internals;
  assert.deepEqual(splitMarkdownBlocks("# T\ntext\n\n- a\n- b\n\n  more\n\n```\nx\n\ny\n```\nafter"), [
    "# T", "text", "- a\n- b\n\n  more", "```\nx\n\ny\n```", "after",
  ]);
  // Without blank lines: a list or a fence begins right after a paragraph
  // (reviews 2026-12-03); a plain line right after an item belongs to it.
  assert.deepEqual(splitMarkdownBlocks("Intro\n- a\n- b\nlazy"), ["Intro", "- a\n- b\nlazy"]);
  assert.deepEqual(splitMarkdownBlocks("Intro:\n```js\nx\n```\nAfter"), ["Intro:", "```js\nx\n```", "After"]);
  // A number list after a bullet list is another list; a number other than 1
  // does not end a paragraph.
  assert.deepEqual(splitMarkdownBlocks("- a\n- b\n\n1. c\n2. d"), ["- a\n- b", "1. c\n2. d"]);
  assert.deepEqual(splitMarkdownBlocks("In 2026\n7. is a number"), ["In 2026\n7. is a number"]);
  // "```code``` here" is a code span, not a fence that swallows the rest.
  assert.deepEqual(splitMarkdownBlocks("```code``` here\n\nNext"), ["```code``` here", "Next"]);
  // Nested items and code inside an item stay with the list.
  assert.deepEqual(splitMarkdownBlocks("- a\n  - b\n  ```\n  x\n  ```\n- c\n\nEnd"), ["- a\n  - b\n  ```\n  x\n  ```\n- c", "End"]);
});

test("site data: a code span with triple backticks hides nothing after it", () => {
  const { withoutFencedCode, genuiObjects } = siteContent.__internals;
  const text = "```code``` here\n[x](sandbox:/mnt/data/a.csv)";
  assert.equal(withoutFencedCode(text), text);
  assert.deepEqual(genuiObjects("```x``` genui{\"a\":1}\n```\ngenui{\"b\":2}\n```\n`genui{\"c\":3}` genui{\"d\":4}"), [{ a: 1 }, { d: 4 }]);
});

test("file types: a language for the code block, and text told from binary", () => {
  assert.equal(siteContent.fileLanguage("a.CSV", ""), "csv");
  assert.equal(siteContent.fileLanguage("noext", "text/markdown; charset=utf-8"), "markdown");
  assert.equal(siteContent.isTextFile("a.png", "image/png"), false);
  assert.equal(siteContent.isTextFile("a.md", ""), true);
  assert.equal(siteContent.isTextFile("a.bin", "application/octet-stream"), false);
  assert.equal(siteContent.isTextFile("data", "application/json"), true);
});

// ------------------------------------------------------------- Claude cards

const DOC_ID = "00000000-0000-4000-8000-0000000000d1";
const PAGE_ID = "00000000-0000-4000-8000-0000000000a1";

function claudeCard({ artifact, title, line, document = false }) {
  return `<div data-cds="Card" data-file-row-card=""><span aria-hidden="true"></span><div data-cds-card-body=""><div><div><span aria-hidden="true">` +
    (document ? '<span data-artifact-mark="document"><span data-cds="Icon" aria-hidden="true"></span></span>' : '<span data-cds="Icon" aria-hidden="true"></span>') +
    `</span><div><div><span data-cds="CardLink" role="button" tabindex="0" data-opens-artifact="https://claude.ai/code/artifact/${artifact}" data-testid="frame-card-open" aria-label="View ${title}" aria-describedby="d-${artifact}">${title}</span></div>` +
    `<div id="d-${artifact}"><span>${line}</span><span><span>·</span>Only you</span></div></div></div>` +
    `<div><div><button type="button" aria-label="Share ${title}" data-testid="frame-card-share" data-opens-artifact="https://claude.ai/code/artifact/${artifact}"></button></div></div></div></div></div>`;
}

const FILE_CARD = `<div data-transcript-stays-put=""><div data-testid="file-card-stack"><div data-cds="Card" data-testid="file-card-block" data-file-row-card=""><span aria-hidden="true"></span><div data-cds-card-body=""><div><div><span aria-hidden="true"></span>` +
  `<div><div><span data-cds="CardLink" role="button" tabindex="0" data-testid="file-card-open" aria-describedby="f1" aria-label="View Orbit notes examples">Orbit notes examples</span></div>` +
  `<div id="f1"><span>Table</span><span><span>·</span>CSV</span></div></div></div>` +
  `<div><button type="button" aria-label="Download Orbit notes examples"></button></div></div></div></div></div></div>`;

function claudeTurn(index, prompt, replyHtml) {
  const key = `00000000-0000-4000-8000-00000000010${index}`;
  return `<div data-testid="transcript-row" data-perf-row="human"><div role="article"><div data-transcript-row=""><div data-cds="UserMessage" data-turn-key="${key}"><div data-testid="user-message"><p class="whitespace-pre-wrap break-words">${prompt}</p></div></div></div></div></div>` +
    `<div data-testid="transcript-row" data-perf-row="assistant"><div role="article"><div data-transcript-row=""><div data-cds="AssistantMessage" data-testid="assistant-message" data-turn-key="${key}-hub-reply" data-is-streaming="false">` +
    `<div>${replyHtml}</div></div></div></div></div>`;
}

const prose = (text) => `<div data-cds="Prose"><div class="standard-markdown"><p>${text}</p></div></div>`;
const cardRow = (card) => `<div data-find-omitted=""><span><div data-transcript-stays-put=""><div>${card}</div></div></span></div>`;

function claudeChat() {
  return `<div data-testid="bardhub-claudechat-root"><div class="overflow-y-auto">` +
    claudeTurn(1, "Hi, I would like to ask for your help to draft the brief.", prose("I drafted the brief.") + cardRow(claudeCard({ artifact: DOC_ID, title: "Orbit Notes Project Brief", line: "Claude Docs", document: true })) + prose("Tell me what to change.")) +
    claudeTurn(2, "Thanks, please help me make a to-do page.", prose("Here is the page.") + cardRow(claudeCard({ artifact: PAGE_ID, title: "Orbit Notes To-do", line: "Artifact" }))) +
    claudeTurn(3, "Thanks, please help me with a table of examples.", prose("Here is the table.") + FILE_CARD) +
    `</div></div>`;
}

const CLAUDE_SUPPLEMENTS = {
  claude: [
    { messageId: "r1", turnKey: "00000000-0000-4000-8000-000000000101", kind: "document", id: DOC_ID, name: "", title: "Orbit Notes Project Brief", language: "markdown", text: "# Orbit Notes Project Brief\n\n## Overview\n\nNotes in orbit." },
    { messageId: "r2", turnKey: "00000000-0000-4000-8000-000000000102", kind: "page", id: PAGE_ID, name: "index.html", title: "Orbit Notes To-do", language: "html", text: "<!doctype html><h1>To-do</h1><script>document.title='x'</script>" },
    { messageId: "r3", turnKey: "00000000-0000-4000-8000-000000000103", kind: "file", id: "/mnt/user-data/outputs/orbit-notes-examples.csv", name: "orbit-notes-examples.csv", title: "orbit-notes-examples.csv", language: "csv", text: "name,kind\nmoon,note" },
  ],
};

test("Claude cards: each artifact and file is its card's label and link, then its content in full", (t) => {
  const document = load(t, claudeChat(), CLAUDE_URL);
  const conversation = extract(document, CLAUDE_URL, { supplements: CLAUDE_SUPPLEMENTS });
  const replies = conversation.messages.filter((message) => message.role === "Assistant").map((message) => message.markdown);
  assert.equal(replies[0], [
    "I drafted the brief.",
    "",
    `[Artifact: Orbit Notes Project Brief (document)](https://claude.ai/code/artifact/${DOC_ID})`,
    "",
    "```markdown",
    "# Orbit Notes Project Brief",
    "",
    "## Overview",
    "",
    "Notes in orbit.",
    "```",
    "",
    "Tell me what to change.",
  ].join("\n"));
  assert.match(replies[1], new RegExp(`\\[Artifact: Orbit Notes To-do \\(web page\\)\\]\\(https://claude\\.ai/code/artifact/${PAGE_ID}\\)\\n\\n\`\`\`html\\n<!doctype html><h1>To-do</h1>`));
  assert.match(replies[2], /^Here is the table\.\n\n\[Generated file: orbit-notes-examples\.csv\]\n\n```csv\nname,kind\nmoon,note\n```$/);
  assert.deepEqual(conversation.warnings.filter((warning) => /artifacts or files/.test(warning)), []);
});

test("Claude cards without the conversation data: label and link, a document still named one, and a warning", (t) => {
  const document = load(t, claudeChat(), CLAUDE_URL);
  const plain = extract(document, CLAUDE_URL);
  const replies = plain.messages.filter((message) => message.role === "Assistant").map((message) => message.markdown);
  assert.equal(replies[0], `I drafted the brief.\n\n[Artifact: Orbit Notes Project Brief (document)](https://claude.ai/code/artifact/${DOC_ID})\n\nTell me what to change.`);
  assert.equal(replies[1], `Here is the page.\n\n[Artifact: Orbit Notes To-do](https://claude.ai/code/artifact/${PAGE_ID})`);
  assert.equal(replies[2], "Here is the table.\n\n[Generated file: Orbit notes examples.csv]");

  const unavailable = extract(document, CLAUDE_URL, { supplements: { unavailable: true } });
  const warning = unavailable.warnings.find((entry) => /artifacts or files/.test(entry));
  assert.ok(warning, unavailable.warnings.join(" | "));
  assert.match(warning, /^3 artifacts or files/);
});

test("Claude cards: a card whose reply made no version of it is not given another reply's", (t) => {
  const document = load(t, claudeChat(), CLAUDE_URL);
  const supplements = { claude: CLAUDE_SUPPLEMENTS.claude.map((entry) => (entry.kind === "document" ? { ...entry, turnKey: "elsewhere" } : entry)) };
  const reply = extract(document, CLAUDE_URL, { supplements }).messages[1].markdown;
  assert.doesNotMatch(reply, /```/);
});

// ------------------------------------------------------------- ChatGPT

const chatgptFileCard = (name) =>
  `<div><span><button aria-label="Open preview of ${name}" type="button"></button><span><svg></svg><span><span title="${name}">${name}</span><span><span>Document</span><span data-markdown-copy="exclude">Open file</span></span></span><span><span><button type="button" aria-label="Download file"></button></span></span></span></span></div>`;

function chatgptChat(replyHtml) {
  return `<main><article data-message-author-role="user"><div class="whitespace-pre-wrap">Hi, I would like to ask for your help to write the notes.</div></article>` +
    `<article data-message-author-role="assistant" data-message-id="a1"><div class="markdown prose">${replyHtml}</div></article></main>`;
}

test("ChatGPT generated files: the text of a file the reply made, by its message and name", (t) => {
  const document = load(t, chatgptChat(`<p>Here it is.</p>${chatgptFileCard("orbit_notes.md")}${chatgptFileCard("chart.png")}`), CHATGPT_URL);
  const supplements = {
    chatgptFiles: [
      { messageId: "other", name: "orbit_notes.md", language: "markdown", text: "# Wrong one", binary: false },
      { messageId: "a1", name: "orbit_notes.md", language: "markdown", text: "# Orbit notes\n\n```js\nx\n```", binary: false },
      { messageId: "a1", name: "chart.png", language: "", text: null, binary: true, dataUrl: "data:image/png;base64,iVBORw0KGgo=" },
    ],
    chatgptMaps: [],
  };
  const conversation = extract(document, CHATGPT_URL, { supplements });
  assert.equal(conversation.messages[1].markdown, [
    "Here it is.",
    "",
    "[Generated file: orbit_notes.md]",
    "",
    "````markdown",
    "# Orbit notes",
    "",
    "```js",
    "x",
    "```",
    "````",
    "",
    "[Generated file: chart.png]",
  ].join("\n"));
  // A file that is not text has no content to show; that is not a loss.
  assert.deepEqual(conversation.warnings.filter((warning) => /artifacts or files/.test(warning)), []);
});

test("ChatGPT generated files: a file with Windows line ends shows without carriage returns", (t) => {
  const document = load(t, chatgptChat(`<p>Here.</p>${chatgptFileCard("notes.csv")}`), CHATGPT_URL);
  const supplements = { chatgptMaps: [], chatgptFiles: [{ messageId: "a1", name: "notes.csv", language: "csv", text: "a,b\r\n1,2\r\n", binary: false }] };
  assert.equal(extract(document, CHATGPT_URL, { supplements }).messages[1].markdown, "Here.\n\n[Generated file: notes.csv]\n\n```csv\na,b\n1,2\n```");
});

// Live 2026-12-03: ChatGPT asking which of two generated images the reader
// prefers. The round has no reply unit and no Markdown body; the images were
// dropped with the whole reply.
test("ChatGPT: two generated images to choose between are the reply, without the question's buttons", (t) => {
  const tile = (n) => `<div data-web-image-tile="true"><button type="button" data-testid="generated-image-preview" aria-label="Generated image ${n}"><img width="1254" height="1254" alt="Generated image ${n}" src="blob:https://chatgpt.com/0000-${n}"></button></div>`;
  const option = (n) => `<div><div><div><div><div data-testid="generated-image-gallery"><div>${tile(n)}</div></div></div></div><span>${n}</span></div><button type="button">Image ${n} is better</button></div>`;
  const document = load(t,
    `<main><div data-turn-key="00000000-0000-4000-8000-0000000000e1">` +
      `<div data-chatgpt-search-unit-key="00000000-0000-4000-8000-0000000000e1:0:user"><div data-user-message-bubble=""><div class="whitespace-pre-wrap">Thanks, please help me make an icon.</div></div></div>` +
      `<div data-response-body="m1 m2" data-chatgpt-search-message-ids="m1 m2"><div><div><span>Which image do you like more?</span><button type="button">Skip</button></div><div>${option(1)}${option(2)}</div></div></div>` +
      `</div></main>`,
    CHATGPT_URL);
  const conversation = extract(document, CHATGPT_URL);
  assert.deepEqual(conversation.messages.map((message) => [message.role, message.markdown]), [
    ["User", "Thanks, please help me make an icon."],
    ["Assistant", "[image: Generated image 1]\n\n[image: Generated image 2]"],
  ]);
  const html = extract(document, CHATGPT_URL, { target: "html" });
  assert.deepEqual(html.htmlTokens.images, ["blob:https://chatgpt.com/0000-1", "blob:https://chatgpt.com/0000-2"]);
});

const MAP_WIDGET =`<div data-testid="businesses-map-widget"><div><div data-testid="chatgpt-map-canvas"><div><canvas aria-label="Map" role="region" width="960" height="500"></canvas>` +
  `<div><div data-map-marker-longitude="1" data-map-marker-latitude="2"><button type="button" aria-label="Orbit Café"><span><span>☕</span></span></button><span data-map-label-blocker="" aria-hidden="true">Orbit Café</span></div></div>` +
  `<div><div data-map-marker-longitude="3" data-map-marker-latitude="4"><button type="button" aria-label="Orbit Hall"><span><span>📍</span></span></button><span data-map-label-blocker="" aria-hidden="true">Orbit Hall</span></div></div>` +
  `</div><div><a href="https://www.mapbox.com/" aria-label="Mapbox homepage"></a></div><div>Use two fingers to move the map</div><div>Use ctrl + scroll to zoom the map</div></div>` +
  `<div><button type="button" aria-label="Expand map"></button></div></div></div>`;

test("ChatGPT map widget: its places are listed under it, with their addresses when the data has them", (t) => {
  const document = load(t, chatgptChat(`<p>Two places:</p>${MAP_WIDGET}<p>Enjoy.</p>`), CHATGPT_URL);
  const plain = extract(document, CHATGPT_URL).messages[1].markdown;
  assert.equal(plain, "Two places:\n\n[Visual: Map (map)]\n\n- Orbit Café\n- Orbit Hall\n\nEnjoy.");
  const withData = extract(document, CHATGPT_URL, { supplements: { chatgptMaps: [{ messageId: "a1", points: [
    { name: "Orbit Hall", address: "2 Example Road", icon: "📍" },
    { name: "Orbit Café", address: "1 Example Street", icon: "☕" },
  ] }], chatgptFiles: [] } }).messages[1].markdown;
  assert.equal(withData, "Two places:\n\n[Visual: Map (map)]\n\n- Orbit Café: 1 Example Street\n- Orbit Hall: 2 Example Road\n\nEnjoy.");
});

// ------------------------------------------------------------- Gemini

const GEMINI_DOC_CHIP = `<immersive-entry-chip><inline-preview><div class="inline-preview-container"><div class="title-container"><div class="title-wrapper"><div class="title gds-body-l">Orbit Notes Project Brief</div>` +
  `<gem-icon-button arialabel="Saved"><button aria-label="Saved"></button></gem-icon-button></div><gem-button arialabel="Export"><button aria-label="Export"><span>Export</span></button></gem-button></div>` +
  `<div class="iframe-wrapper"><div class="doc-preview"><immersive-editor><div class="immersive-editor-container"><div class="immersive-editor markdown stronger"><div contenteditable="true" class="ProseMirror">` +
  `<h1>Project Brief: Orbit Notes</h1><h2>Overview</h2><p>Orbit Notes keeps <strong>ideas</strong> in orbit.</p><ul><li><p><strong>Spatial Canvas:</strong> arrange notes.</p></li><li><p>Quick Capture</p></li></ul>` +
  `</div></div></div></immersive-editor></div></div></div></inline-preview></immersive-entry-chip>`;

function geminiChat(replyHtml) {
  return `<chat-window><div class="conversation-container"><user-query><div class="query-text"><p class="query-text-line">Hi, I would like to ask for your help to write a brief.</p></div></user-query>` +
    `<model-response><message-content><div class="markdown markdown-main-panel"><p>Here is the brief.</p>` +
    `<div class="attachment-container unknown md-has-block-component"><response-element class="no-md">${replyHtml}</response-element></div></div></message-content></model-response></div></chat-window>`;
}

test("Gemini Canvas document: the document from its chip, in full, instead of a visual placeholder", (t) => {
  const document = load(t, geminiChat(GEMINI_DOC_CHIP), GEMINI_URL);
  const conversation = extract(document, GEMINI_URL);
  const reply = conversation.messages[conversation.messages.length - 1].markdown;
  assert.match(reply, /\[Canvas: Orbit Notes Project Brief \(document\)\]\n\n```markdown\n# Project Brief: Orbit Notes\n\n## Overview\n\nOrbit Notes keeps \*\*ideas\*\* in orbit\.\n\n- \*\*Spatial Canvas:\*\* arrange notes\.\n- Quick Capture\n```/, reply);
  assert.doesNotMatch(reply, /Visual:|Export|Saved/);
});

// ------------------------------------------------------------- HTML export

test("HTML: a content card is a box with its content behind a toggle, a page runs, a file downloads", (t) => {
  const document = load(t, claudeChat(), CLAUDE_URL);
  const conversation = extract(document, CLAUDE_URL, { supplements: CLAUDE_SUPPLEMENTS, target: "html" });
  const page = conversation.htmlTokens.items.find((item) => item && item.type === "content" && item.runnable);
  assert.ok(page && page.key, "the web page can run");
  const { html } = render(conversation, {
    visualReplays: { [page.key]: { poster: "<!doctype html><p>poster</p>", height: 640, hosts: [], embedded: false, note: "The page as published." } },
  });
  // The document: rendered from its Markdown, its headings below the page's.
  assert.match(html, /<div class="visual attachment" role="group" aria-label="Artifact: Orbit Notes Project Brief"><span class="visual-label"><span class="attachment-label">Artifact<\/span><span class="visual-title"><a href="https:\/\/claude\.ai\/code\/artifact\/[^"]+" rel="noopener noreferrer" target="_blank">Orbit Notes Project Brief<\/a><\/span><span class="visual-kind">document<\/span><\/span>/);
  assert.match(html, /<summary>Show the document \(\d+ characters\)<\/summary><div class="attachment-document">\n<h4>Orbit Notes Project Brief<\/h4>\n<h5>Overview<\/h5>\n<p>Notes in orbit\.<\/p>/);
  // The page: its interactive version, then its source; its script is text.
  assert.match(html, /<details class="visual-replay"><summary>Open the page<\/summary>[\s\S]*?<\/details><details class="attachment-body"><summary>Show the page's source/);
  assert.match(html, /&lt;script&gt;document\.title=&#39;x&#39;&lt;\/script&gt;|&lt;script&gt;document\.title='x'&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /script-src 'unsafe-inline'/, "a page that runs needs the replay policy");
  // The file: its text, and a download of it by name.
  assert.match(html, /<summary>Show the file \(\d+ characters\)<\/summary><div class="code-block"><div class="code-language">csv<\/div><pre><code class="language-csv">name,kind\nmoon,note<\/code><\/pre><\/div><\/details>/);
  assert.match(html, /<a class="attachment-download" href="data:application\/octet-stream;base64,bmFtZSxraW5kCm1vb24sbm90ZQ==" download="orbit-notes-examples\.csv">Download orbit-notes-examples\.csv<\/a>/);
});

test("HTML: a card without content says so; a binary file downloads from its stored copy", (t) => {
  const missing = extract(load(t, claudeChat(), CLAUDE_URL), CLAUDE_URL, { supplements: { unavailable: true }, target: "html" });
  const { html } = render(missing);
  assert.equal((html.match(/Not captured: the export could not read its content\./g) || []).length, 3);
  assert.match(html, /script-src 'none'|default-src 'none'; img-src/);
  assert.doesNotMatch(html, /script-src 'unsafe-inline'/);

  const document = load(t, chatgptChat(`<p>Here.</p>${chatgptFileCard("chart.png")}`), CHATGPT_URL);
  const conversation = extract(document, CHATGPT_URL, { target: "html", supplements: { chatgptMaps: [], chatgptFiles: [
    { messageId: "a1", name: "chart.png", language: "", text: null, binary: true, dataUrl: "data:image/png;base64,iVBORw0KGgo=" },
  ] } });
  const binary = render(conversation).html;
  assert.match(binary, /<a class="attachment-download" href="data:image\/png;base64,iVBORw0KGgo=" download="chart\.png">Download chart\.png<\/a>/);
  assert.doesNotMatch(binary, /Not captured|Not stored/);
});

test("HTML: a document's own Markdown cannot add markup or unsafe links", (t) => {
  const supplements = { claude: [{ ...CLAUDE_SUPPLEMENTS.claude[0], text: "# T\n\n<img src=x onerror=alert(1)>\n\n[bad](javascript:alert(1)) [ok](https://example.com)" }] };
  const conversation = extract(load(t, claudeChat(), CLAUDE_URL), CLAUDE_URL, { supplements, target: "html" });
  const { html } = render(conversation);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /\[bad\]\(javascript:alert\(1\)\)/);
  assert.match(html, /<a href="https:\/\/example\.com" rel="noopener noreferrer" target="_blank">ok<\/a>/);
});

test("HTML: images the export stored show from the file; a page-only image without one keeps its description", (t) => {
  const document = load(t,
    `<main><article data-message-author-role="user"><div class="whitespace-pre-wrap">Hi, please look at this.<img src="blob:https://chatgpt.com/0000" alt="upload"></div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown prose"><p>Seen: <img src="https://images.example.com/a b.png" alt="photo"> and <img src="blob:https://chatgpt.com/1111" alt="made"></p></div></article></main>`,
    CHATGPT_URL);
  const conversation = extract(document, CHATGPT_URL, { target: "html" });
  assert.deepEqual(conversation.htmlTokens.images, ["blob:https://chatgpt.com/0000", "https://images.example.com/a b.png", "blob:https://chatgpt.com/1111"]);
  const stored = "data:image/png;base64,AAAA";
  const { html } = render(conversation, { images: {
    "blob:https://chatgpt.com/0000": { dataUrl: stored },
    "https://images.example.com/a b.png": { dataUrl: "data:image/jpeg;base64,BBBB", width: 320, height: 200 },
    // Not image data: ignored.
    "blob:https://chatgpt.com/1111": { dataUrl: "javascript:alert(1)" },
  } });
  assert.match(html, /<img src="data:image\/png;base64,AAAA" alt="upload" loading="lazy">/);
  assert.match(html, /<img src="data:image\/jpeg;base64,BBBB" alt="photo" width="320" height="200" loading="lazy">/);
  assert.match(html, /\[image: made\]/);
  assert.doesNotMatch(html, /javascript:/);
  // Without stored copies: the web image from the web, the page-only ones by description.
  const plain = render(conversation).html;
  assert.match(plain, /<img src="https:\/\/images\.example\.com\/a%20b\.png" alt="photo" loading="lazy">/);
  assert.match(plain, /\[image: upload\]/);
});
