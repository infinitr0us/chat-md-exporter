const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");

const exporter = require("../src/exporter-core.js");
const htmlExport = require("../src/html-export.js");
const replay = require("../src/visual-replay.js");
const siteContent = require("../src/site-content.js");
const { JSDOM } = require("./dom-helpers.js");
const { libraries } = require("./html-helpers.js");

// Fixes after the Codex and Gemini reviews of the content capture (2026-12-03),
// and ChatGPT's component layout seen in Chrome the same day. Synthetic data in
// the sites' shapes; no real conversation.

const use = (id, name, input) => ({ type: "tool_use", id, name, input });
const result = (id, content, extra = {}) => ({ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: content }], ...extra });

function claudeData(messages, leaf) {
  return { current_leaf_message_uuid: leaf === undefined ? messages[messages.length - 1].uuid : leaf, chat_messages: messages };
}

function reply(uuid, parent, content) {
  return { uuid, sender: "assistant", parent_message_uuid: parent, content };
}

function prompt(uuid, parent) {
  return { uuid, sender: "human", parent_message_uuid: parent, content: [] };
}

const OUT = "/mnt/user-data/outputs";

// ------------------------------------------------------------- Claude files

test("Claude: a file presented twice in one reply has a version for each presentation", () => {
  const path = `${OUT}/notes.md`;
  const data = claudeData([
    prompt("p1", null),
    reply("r1", "p1", [
      use("t1", "create_file", { path, file_text: "one" }), result("t1", "ok"),
      use("t2", "present_files", { filepaths: [path] }), result("t2", "ok"),
      use("t3", "str_replace", { path, old_str: "one", new_str: "two" }), result("t3", "ok"),
      use("t4", "present_files", { filepaths: [path] }), result("t4", "ok"),
    ]),
  ]);
  assert.deepEqual(siteContent.claudeVersions(data).map((entry) => entry.text), ["one", "two"]);
});

test("Claude: the text editor's create, insert, view and undo are followed or make the file unknown", () => {
  const path = `${OUT}/plan.md`;
  const tool = "str_replace_based_edit_tool";
  const present = (id) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const data = claudeData([
    prompt("p1", null),
    reply("r1", "p1", [
      use("t1", tool, { command: "create", path, file_text: "a\nc" }), result("t1", "ok"),
      use("t2", tool, { command: "insert", path, insert_line: 1, insert_text: "b" }), result("t2", "ok"),
      use("t3", tool, { command: "view", path }), result("t3", "a\nb\nc"),
      ...present("t4"),
      use("t5", tool, { command: "undo_edit", path }), result("t5", "ok"),
      ...present("t6"),
    ]),
  ]);
  assert.deepEqual(siteContent.claudeVersions(data).map((entry) => entry.text), ["a\nb\nc", null]);
});

test("Claude: MultiEdit applies its edits; a copy into outputs carries the text; a shell write makes it unknown", () => {
  const work = "/home/claude/report.md";
  const data = claudeData([
    prompt("p1", null),
    reply("r1", "p1", [
      use("t1", "Write", { file_path: work, content: "alpha beta" }), result("t1", "ok"),
      use("t2", "MultiEdit", { file_path: work, edits: [{ old_string: "alpha", new_string: "one" }, { old_string: "beta", new_string: "two" }] }), result("t2", "ok"),
      use("t3", "bash_tool", { command: `mkdir -p ${OUT} && cp ${work} ${OUT}/` }), result("t3", ""),
      use("t4", "present_files", { filepaths: [`${OUT}/report.md`] }), result("t4", "ok"),
      use("t5", "bash_tool", { command: `sed -i 's/one/uno/' ${OUT}/report.md` }), result("t5", ""),
      use("t6", "present_files", { filepaths: [`${OUT}/report.md`] }), result("t6", "ok"),
    ]),
  ]);
  assert.deepEqual(siteContent.claudeVersions(data).map((entry) => entry.text), ["one two", null]);
});

test("Claude: without a leaf, a branched conversation follows nothing; an unbranched one is read in order", () => {
  const path = `${OUT}/a.md`;
  const write = (id, text) => [use(id, "create_file", { path, file_text: text }), result(id, "ok"),
    use(`${id}p`, "present_files", { filepaths: [path] }), result(`${id}p`, "ok")];
  const branched = { chat_messages: [prompt("p1", null), { ...reply("r1", "p1", write("t1", "first")), index: 1 }, { ...reply("r2", "p1", write("t2", "second")), index: 2 }] };
  assert.deepEqual(siteContent.claudeVersions(branched), []);
  const straight = { chat_messages: [{ ...reply("r1", "p1", write("t1", "first")), index: 1 }, { ...prompt("p1", null), index: 0 }] };
  assert.deepEqual(siteContent.claudeVersions(straight).map((entry) => entry.text), ["first"]);
});

test("Claude: a web page's own stylesheet and script go into the exported page", () => {
  const data = claudeData([
    prompt("p1", null),
    reply("r1", "p1", [
      use("t1", "mcp__Artifacts__publish_files", { slug: "page-1", title: "Page", files: [
        { as: "index.html", content: "<html><head><link rel=\"stylesheet\" href=\"./local.css\"><link rel=\"stylesheet\" href=\"https://cdn.example/x.css\"></head><body><script src=\"app.js\" defer></script></body></html>" },
        { as: "local.css", content: "body{color:red}" },
        { as: "app.js", content: "console.log('</script>')" },
      ] }),
      result("t1", JSON.stringify({ slug: "page-1" })),
    ]),
    prompt("p2", "r1"),
    reply("r2", "p2", [
      use("t2", "mcp__Artifacts__publish_files", { slug: "page-1", mode: "patch", files: [{ as: "local.css", content: "body{color:blue}" }] }),
      result("t2", JSON.stringify({ slug: "page-1" })),
    ]),
  ]);
  const pages = siteContent.claudeVersions(data).map((entry) => entry.text);
  assert.equal(pages.length, 2);
  assert.match(pages[0], /<style>body\{color:red\}<\/style>/);
  assert.match(pages[1], /<style>body\{color:blue\}<\/style>/);
  assert.match(pages[0], /href="https:\/\/cdn\.example\/x\.css"/, "a web address is left alone");
  // A deferred script runs after the page, as it did: it goes before </body>.
  assert.match(pages[0], /<body><script>console\.log\('<\\\/script>'\)<\/script><\/body>/);
});

// ----------------------------------------------------------- Claude Docs

const ARTIFACT = "00000000-0000-4000-8000-0000000000d2";

function createDoc(id, markdown, extra = {}) {
  return [
    use(id, "mcp__Claude_Docs__batch", { container: { kind: "project", create: { name: "Brief", doc: { blocks: {}, markdown } } }, batch: [], ...extra }),
    result(id, JSON.stringify({ acks: [{ id: "node-1", session: "s1", xml: "<doc><p id='.1'>A</p><p id='.2'>B</p><p id='.3'>C</p></doc>" }],
      created: { minted: ARTIFACT }, frame: { slug: ARTIFACT } })),
  ];
}

function updateDoc(id, ops, xml) {
  return [
    use(id, "mcp__claude_ai_Claude_Docs__update", { container: { kind: "project", id: ARTIFACT }, ref: { object: "node", id: "node-1" }, payload: { ops } }),
    result(id, JSON.stringify({ session: "s2", xml })),
  ];
}

test("Claude Docs: a document made complete in one call has a version", () => {
  const data = claudeData([prompt("p1", null), reply("r1", "p1", createDoc("t1", "A\n\nB\n\nC"))]);
  assert.deepEqual(siteContent.claudeVersions(data).map((entry) => [entry.kind, entry.id, entry.text]), [["document", ARTIFACT, "A\n\nB\n\nC"]]);
});

test("Claude Docs: a creation with batch operations, a replacement of separate blocks and an unknown side are not followed", () => {
  const withOps = claudeData([prompt("p1", null), reply("r1", "p1", createDoc("t1", "A\n\nB\n\nC", { batch: [{ op: "x" }] }))]);
  assert.equal(siteContent.claudeVersions(withOps)[0].text, null);
  const apart = claudeData([prompt("p1", null), reply("r1", "p1", [
    ...createDoc("t1", "A\n\nB\n\nC"),
    ...updateDoc("t2", [{ op: "replace", target: { kind: "blocks", ids: ["s1.1", "s1.3"] }, with: { as: "markdown", from: { content: "X" } } }], "<doc><p id='.1'>X</p></doc>"),
  ])]);
  assert.equal(siteContent.claudeVersions(apart)[0].text, null);
  const side = claudeData([prompt("p1", null), reply("r1", "p1", [
    ...createDoc("t1", "A\n\nB\n\nC"),
    ...updateDoc("t2", [{ op: "insert", side: "inside", target: { kind: "blocks", ids: ["s1.1"] }, source: { as: "markdown", from: { content: "X" } } }], "<doc><p id='.1'>X</p></doc>"),
  ])]);
  assert.equal(siteContent.claudeVersions(side)[0].text, null);
});

test("Claude Docs: an op that wrote nothing (<doc/>) keeps the next op's block ids", () => {
  const { opBlocks } = siteContent.__internals;
  assert.deepEqual(opBlocks("<doc/><doc op='1'><p id='.1'>New</p></doc><doc op='2'/>", "s2"), [[], ["s2.1"], []]);
  const data = claudeData([prompt("p1", null), reply("r1", "p1", [
    ...createDoc("t1", "A\n\nB\n\nC"),
    ...updateDoc("t2", [
      { op: "delete", target: { kind: "blocks", ids: ["s1.2"] } },
      { op: "insert", side: "after", target: { kind: "blocks", ids: ["s1.3"] }, source: { as: "markdown", from: { content: "D" } } },
      { op: "replace", target: { kind: "blocks", ids: ["s2.1"] }, with: { as: "markdown", from: { content: "E" } } },
    ], "<doc/><doc><p id='.1'>D</p></doc><doc><p id='.2'>E</p></doc>"),
  ])]);
  assert.equal(siteContent.claudeVersions(data)[0].text, "A\n\nC\n\nE");
});

// ------------------------------------------------------------------ ChatGPT

function chatGptData(messages) {
  const mapping = { root: { parent: null, message: null } };
  let parent = "root";
  for (const message of messages) {
    mapping[message.id] = { parent, message };
    parent = message.id;
  }
  return { current_node: parent, mapping };
}

const assistant = (id, text, metadata = {}) => ({ id, author: { role: "assistant" }, content: { content_type: "text", parts: [text] }, metadata });

test("ChatGPT: sandbox links with parentheses, spaces in angle brackets and a title", () => {
  const data = chatGptData([assistant("a1", [
    "[one](sandbox:/mnt/data/report(1).csv)",
    "[two](<sandbox:/mnt/data/my notes.md>)",
    "[three](sandbox:/mnt/data/plan.txt \"Plan\")",
  ].join("\n"))]);
  assert.deepEqual(siteContent.chatGptSandboxFiles(data).map((file) => file.path), [
    "/mnt/data/report(1).csv", "/mnt/data/my notes.md", "/mnt/data/plan.txt",
  ]);
});

test("ChatGPT: a map's places from its content reference when the text is in the component layout", () => {
  const marker = (points) => `genui${JSON.stringify({ map_widget_v2: { points } })}`;
  const first = [{ name: "Moon Base", address: "1 Crater Road" }];
  const second = [{ name: "Orbit Cafe", address: "2 Ring Street" }];
  // The text as the component layout stores it: no genui marker.
  const text = `<row><box>Intro</box></row>\n\n<MapWidgetV2 points={${JSON.stringify(first)}}/>\n\nMore\n\n<MapWidgetV2 points={${JSON.stringify(second)}}/>`;
  const data = chatGptData([assistant("a1", text, { content_references: [
    { type: "client_defined_widget", matched_text: marker(second), start_idx: 90 },
    { type: "grouped_webpages", matched_text: "citeturn0search1", start_idx: 10 },
    { type: "client_defined_widget", matched_text: marker(first), start_idx: 40 },
  ] })]);
  assert.deepEqual(siteContent.chatGptMaps(data).map((map) => map.points.map((point) => point.name)), [["Moon Base"], ["Orbit Cafe"]]);
  // The text form, when present, is used and the references are not added again.
  const classic = chatGptData([assistant("a2", `See ${marker(first)} here`, { content_references: [
    { type: "client_defined_widget", matched_text: marker(first), start_idx: 4 },
  ] })]);
  assert.equal(siteContent.chatGptMaps(classic).length, 1);
});

test("ChatGPT: a chart's replay from its content reference when the text is in the component layout", () => {
  const spec = { chartType: "bar", meta: { title: "Orbit sizes" }, xKey: "name", series: [{ dataKey: "size", label: "Size" }], data: [{ name: "Moon", size: 1 }] };
  const marker = `genui${JSON.stringify({ chart: { content: spec } })}`;
  const data = chatGptData([assistant("a1", "<row><box>Sizes</box></row>\n\n<ChartV2 />", { content_references: [
    { type: "client_defined_widget", matched_text: marker, start_idx: 30 },
  ] })]);
  assert.deepEqual(replay.chatGptCharts(data).map((chart) => [chart.title, chart.messageId]), [["Orbit sizes", "a1"]]);
});

// --------------------------------------------------------- the export itself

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
  return htmlExport.serializeHtml(conversation, { ...libraries(), exportedAt: "2026-01-01T00:00:00Z", ...options }).html;
}

const replies = (conversation) => conversation.messages.filter((message) => message.role === "Assistant").map((message) => message.markdown);

// ChatGPT, as in tests/content-capture-2026-12.test.js.
const chatgptFileCard = (name) =>
  `<div><span><button aria-label="Open preview of ${name}" type="button"></button><span><svg></svg><span><span title="${name}">${name}</span><span><span>Document</span><span data-markdown-copy="exclude">Open file</span></span></span><span><span><button type="button" aria-label="Download file"></button></span></span></span></span></div>`;

function chatgptChat(...repliesHtml) {
  return `<main>${repliesHtml.map((html, index) =>
    `<article data-message-author-role="user"><div class="whitespace-pre-wrap">Hi, I would like to ask for your help with part ${index + 1}.</div></article>` +
    `<article data-message-author-role="assistant" data-message-id="a${index + 1}"><div class="markdown prose">${html}</div></article>`).join("")}</main>`;
}

const chatgptFile = (messageId, name, fields) => ({ messageId, name, language: "", text: null, binary: false, ...fields });

test("ChatGPT files: a card shown again takes the reply's next file of that name, never another reply's", (t) => {
  const document = load(t, chatgptChat(
    `<p>Drafts:</p>${chatgptFileCard("notes.md")}${chatgptFileCard("notes.md")}${chatgptFileCard("notes.md")}`,
    `<p>Again:</p>${chatgptFileCard("notes.md")}`,
  ), CHATGPT_URL);
  const supplements = { chatgptMaps: [], chatgptFiles: [
    chatgptFile("a1", "notes.md", { text: "first", language: "markdown" }),
    chatgptFile("a1", "notes.md", { text: "second", language: "markdown" }),
  ] };
  const conversation = extract(document, CHATGPT_URL, { supplements });
  const [first, second] = replies(conversation);
  assert.equal(first, [
    "Drafts:", "",
    "[Generated file: notes.md]", "", "```markdown", "first", "```", "",
    "[Generated file: notes.md]", "", "```markdown", "second", "```", "",
    // More cards than files: the last one again.
    "[Generated file: notes.md]", "", "```markdown", "second", "```",
  ].join("\n"));
  assert.equal(second, "Again:\n\n[Generated file: notes.md]");
  assert.ok(conversation.warnings.some((warning) => /^1 artifact or file is exported as its name only/.test(warning)), conversation.warnings.join(" | "));
});

test("ChatGPT files: a file too large to read or that failed to download says so, in Markdown and HTML", (t) => {
  const document = load(t, chatgptChat(`<p>Files:</p>${chatgptFileCard("big.bin")}${chatgptFileCard("gone.csv")}`), CHATGPT_URL);
  const supplements = { chatgptMaps: [], chatgptFiles: [
    chatgptFile("a1", "big.bin", { tooLarge: 30 * 1024 * 1024 }),
    chatgptFile("a1", "gone.csv", { failed: true }),
  ] };
  const conversation = extract(document, CHATGPT_URL, { supplements });
  assert.equal(replies(conversation)[0], [
    "Files:", "",
    "[Generated file: big.bin]", "", "(Content not included: the file is 30.0 MB, larger than the export reads.)", "",
    "[Generated file: gone.csv]", "", "(Content not included: the file could not be downloaded from the site.)",
  ].join("\n"));
  assert.deepEqual(conversation.warnings.filter((warning) => /generated file|artifact/.test(warning)), [
    "1 generated file is exported as its name only: it is larger than the export reads.",
    "1 generated file is exported as its name only: it could not be downloaded from ChatGPT.",
  ]);
  const html = render(extract(document, CHATGPT_URL, { supplements, target: "html" }));
  assert.match(html, /Not included: the file is 30\.0 MB, larger than the export reads\./);
  assert.match(html, /Not captured: the file could not be downloaded from the site\./);
  assert.doesNotMatch(html, /could not read its content/);
});

// Codex review 2026-12-03: a download stopped at the limit only knows a lower bound.
test("ChatGPT files: a file whose download stopped at the limit is said to be more than that", (t) => {
  const document = load(t, chatgptChat(`<p>Files:</p>${chatgptFileCard("huge.bin")}`), CHATGPT_URL);
  const supplements = { chatgptMaps: [], chatgptFiles: [chatgptFile("a1", "huge.bin", { tooLarge: 25 * 1024 * 1024, tooLargeAtLeast: true })] };
  assert.match(replies(extract(document, CHATGPT_URL, { supplements }))[0],
    /\[Generated file: huge\.bin\]\n\n\(Content not included: the file is more than 25\.0 MB, larger than the export reads\.\)$/);
  const html = render(extract(document, CHATGPT_URL, { supplements, target: "html" }));
  assert.match(html, /Not included: the file is more than 25\.0 MB, larger than the export reads\./);
});

test("ChatGPT files: past the export's limit for card content, the rest is named and left out", (t) => {
  const names = Array.from({ length: 9 }, (_, index) => `part${index + 1}.txt`);
  const document = load(t, chatgptChat(`<p>Parts:</p>${names.map(chatgptFileCard).join("")}`), CHATGPT_URL);
  // Eight files of 2 MB fill the 16 MB limit; the ninth is left out.
  const big = "x".repeat(2 * 1024 * 1024);
  const supplements = { chatgptMaps: [], chatgptFiles: names.map((name) => chatgptFile("a1", name, { text: big, language: "text" })) };
  const conversation = extract(document, CHATGPT_URL, { supplements, target: "html" });
  const contents = conversation.htmlTokens.items.filter((item) => item && item.type === "content");
  assert.deepEqual(contents.map((item) => item.omitted), [false, false, false, false, false, false, false, false, true]);
  assert.equal(contents[8].text, null);
  assert.ok(conversation.warnings.includes("The content of 1 artifact or file was left out: the export's limit for the content of artifacts and files was reached."), conversation.warnings.join(" | "));
  const markdown = replies(extract(document, CHATGPT_URL, { supplements }))[0];
  assert.ok(markdown.endsWith("[Generated file: part9.txt]\n\n(Content not included: the export's limit for the content of artifacts and files was reached.)"));
});

test("HTML: the content script can leave out the cards' downloads, then their text", (t) => {
  const document = load(t, chatgptChat(`<p>Files:</p>${chatgptFileCard("notes.md")}${chatgptFileCard("chart.png")}`), CHATGPT_URL);
  const supplements = { chatgptMaps: [], chatgptFiles: [
    chatgptFile("a1", "notes.md", { text: "# Notes", language: "markdown" }),
    chatgptFile("a1", "chart.png", { binary: true, dataUrl: "data:image/png;base64,iVBORw0KGgo=" }),
  ] };
  const conversation = extract(document, CHATGPT_URL, { supplements, target: "html" });
  const full = render(conversation);
  assert.equal((full.match(/class="attachment-download"/g) || []).length, 2);

  const noDownloads = render(conversation, { omitContentDownloads: true });
  assert.doesNotMatch(noDownloads, /class="attachment-download"/);
  assert.match(noDownloads, /<summary>Show the document \(\d+ characters\)<\/summary>/);
  assert.match(noDownloads, /Not stored: left out to keep the export within Chrome's size limit\./);

  const noText = render(conversation, { omitContentDownloads: true, omitContentText: true });
  assert.doesNotMatch(noText, /class="attachment-download"|Show the document/);
  assert.match(noText, /Content left out to keep the export within Chrome's size limit\./);
});

const mapWidget = (places) => `<div data-testid="businesses-map-widget"><div><div data-testid="chatgpt-map-canvas"><div><canvas aria-label="Map" role="region" width="960" height="500"></canvas>` +
  places.map((place, index) => `<div><div data-map-marker-longitude="${index}" data-map-marker-latitude="${index}"><button type="button" aria-label="${place}"><span><span>📍</span></span></button><span data-map-label-blocker="" aria-hidden="true">${place}</span></div></div>`).join("") +
  `</div><div>Use two fingers to move the map</div></div><div><button type="button" aria-label="Expand map"></button></div></div></div>`;

test("ChatGPT maps: two maps in one reply each list their own places, also one whose markers were not drawn", (t) => {
  const document = load(t, chatgptChat(`<p>First:</p>${mapWidget(["Moon Base"])}<p>Then:</p>${mapWidget([])}`), CHATGPT_URL);
  const supplements = { chatgptFiles: [], chatgptMaps: [
    { messageId: "a1", points: [{ name: "Orbit Cafe", address: "1 Ring Street" }, { name: "Orbit Hall", address: "2 Ring Street" }] },
    { messageId: "a1", points: [{ name: "Moon Base", address: "1 Crater Road" }] },
  ] };
  assert.equal(replies(extract(document, CHATGPT_URL, { supplements }))[0], [
    "First:", "", "[Visual: Map (map)]", "", "- Moon Base: 1 Crater Road", "",
    "Then:", "", "[Visual: Map (map)]", "", "- Orbit Cafe: 1 Ring Street", "- Orbit Hall: 2 Ring Street",
  ].join("\n"));
});

test("ChatGPT maps: the HTML export pictures the map without the widget's buttons", async () => {
  const dom = new JSDOM(`<!doctype html><title>T</title>${chatgptChat(`<p>Places:</p>${mapWidget(["Orbit Cafe"])}`)}`, { url: CHATGPT_URL });
  const { document } = dom.window;
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: { scrollHeight: 400, clientHeight: 400, scrollTop: 0 } });
  const shots = [];
  const collected = await exporter.collectVirtualizedConversation({
    document,
    window: { innerHeight: 400, scrollTo() {} },
    delayMs: 0,
    stableSteps: 2,
    captureVisual: async (element) => {
      shots.push(exporter.visualPictureElement(element).getAttribute("data-testid"));
      return { dataUrl: "data:image/png;base64,iVBORw0KGgo=", width: 480, height: 250 };
    },
  });
  assert.deepEqual(shots, ["chatgpt-map-canvas"]);
  const conversation = exporter.extractConversation(document, { url: CHATGPT_URL, snapshots: collected.snapshots, target: "html" });
  const html = new JSDOM(render(conversation, { visualImages: collected.pictures })).window.document;
  assert.equal(html.querySelectorAll(".visual-pictured").length, 1);
  assert.match(html.body.textContent, /Orbit Cafe/);
  dom.window.close();
});

// Claude, as in tests/content-capture-2026-12.test.js.
const TURN = "00000000-0000-4000-8000-000000000101";

function claudeTurn(prompt, replyHtml, chips = "") {
  return `<div data-testid="bardhub-claudechat-root"><div class="overflow-y-auto">` +
    `<div data-testid="transcript-row" data-perf-row="human"><div role="article"><div data-transcript-row=""><div data-cds="UserMessage" data-turn-key="${TURN}">${chips}<div data-testid="user-message"><p class="whitespace-pre-wrap break-words">${prompt}</p></div></div></div></div></div>` +
    `<div data-testid="transcript-row" data-perf-row="assistant"><div role="article"><div data-transcript-row=""><div data-cds="AssistantMessage" data-testid="assistant-message" data-turn-key="${TURN}-hub-reply" data-is-streaming="false">` +
    `<div>${replyHtml}</div></div></div></div></div></div></div>`;
}

let cardIds = 0;
function claudeFileCard(label, type, ariaLabel = `View ${label}`) {
  cardIds += 1;
  return `<div data-testid="file-card-stack"><div data-cds="Card" data-testid="file-card-block" data-file-row-card=""><div data-cds-card-body=""><div><div>` +
    `<span data-cds="CardLink" role="button" tabindex="0" data-testid="file-card-open" aria-describedby="fd${cardIds}" aria-label="${ariaLabel}">${label}</span></div>` +
    `<div id="fd${cardIds}"><span>Document</span><span><span>·</span>${type}</span></div></div>` +
    `<div><button type="button" aria-label="Download ${label}"></button></div></div></div></div>`;
}

const prose = (text) => `<div data-cds="Prose"><div class="standard-markdown"><p>${text}</p></div></div>`;

const claudeFile = (name, language, text) => ({ messageId: "r1", turnKey: TURN, kind: "file", id: `/mnt/user-data/outputs/${name}`, name, title: name, language, text });

test("Claude files: cards told apart by type, by a name with dots, and in the order the reply showed them", (t) => {
  const document = load(t, claudeTurn("Hi, I would like to ask for your help with the notes.",
    `${prose("Files:")}${claudeFileCard("notes", "MD")}${claudeFileCard("notes", "CSV")}${claudeFileCard("notes", "MD")}${claudeFileCard("app.config", "JSON", "Ansehen app.config")}${claudeFileCard("notes", "MD")}`), CLAUDE_URL);
  const supplements = { claude: [
    claudeFile("notes.md", "markdown", "first"),
    claudeFile("notes.csv", "csv", "a,b"),
    claudeFile("app.config.json", "json", "{}"),
    claudeFile("notes.md", "markdown", "second"),
  ] };
  const reply = replies(extract(document, CLAUDE_URL, { supplements }))[0];
  const shown = [...reply.matchAll(/\[Generated file: ([^\]]+)\]\n\n```(\w+)\n([^\n]*)\n```/g)].map((match) => match.slice(1));
  assert.deepEqual(shown, [
    ["notes.md", "markdown", "first"],
    ["notes.csv", "csv", "a,b"],
    ["notes.md", "markdown", "second"],
    ["app.config.json", "json", "{}"],
    // More cards than presentations: the last version again.
    ["notes.md", "markdown", "second"],
  ]);
});

// Seen in Chrome 2026-12-03: an uploaded image's chip is a thumbnail named
// only in its label, with the file type after a comma.
test("Claude attachments: an image chip is named from its label without the type; a file chip from its heading", (t) => {
  const chips = `<button type="button" data-testid="file-thumbnail" aria-label="icon-128.png, PNG"><img src="https://claude.ai/thumb/1" alt=""></button>` +
    `<div data-testid="file-thumbnail"><h3>notes, draft.txt</h3><p>2 lines</p><p>TXT</p></div>`;
  const document = load(t, claudeTurn("Hi, I would like to ask for your help with these files.", prose("Sure."), chips), CLAUDE_URL);
  const user = extract(document, CLAUDE_URL).messages.find((message) => message.role === "User").markdown;
  assert.equal(user, "[Attachment: icon-128.png]\n\n[Attachment: notes, draft.txt]\n\nHi, I would like to ask for your help with these files.");
});

test("Claude artifacts: the card's own name, not its button's label in another language or its Share button", (t) => {
  const id = "00000000-0000-4000-8000-0000000000a9";
  const link = `https://claude.ai/code/artifact/${id}`;
  // The Share button comes first here; it opens the artifact too.
  const card = `<div data-cds="Card" data-file-row-card=""><div data-cds-card-body=""><button type="button" aria-label="Partager Orbit" data-testid="frame-card-share" data-opens-artifact="${link}"></button>` +
    `<span data-cds="CardLink" role="button" tabindex="0" data-opens-artifact="${link}" data-testid="frame-card-open" aria-label="Afficher Orbit Plan">Orbit Plan</span></div></div>`;
  const document = load(t, claudeTurn("Thanks, please help me make a plan.", `${prose("Done.")}${card}`), CLAUDE_URL);
  assert.equal(replies(extract(document, CLAUDE_URL))[0], `Done.\n\n[Artifact: Orbit Plan](${link})`);
});

test("cards that need the site's data: Claude's and ChatGPT's, not plain replies or other sites", (t) => {
  const claude = load(t, claudeTurn("q", `<p>Files:</p>${claudeFileCard("notes", "MD")}`), CLAUDE_URL);
  assert.equal(exporter.hasContentCards(claude, "claude"), true);
  assert.equal(exporter.hasContentCards(claude.querySelector("[data-file-row-card]"), "claude"), true, "the card itself");
  assert.equal(exporter.hasContentCards(load(t, claudeTurn("q", prose("No cards.")), CLAUDE_URL), "claude"), false);
  assert.equal(exporter.hasContentCards(load(t, chatgptChat(`<p>A</p>${chatgptFileCard("a.md")}`), CHATGPT_URL), "chatgpt"), true);
  assert.equal(exporter.hasContentCards(load(t, chatgptChat(`<p>A</p>${mapWidget(["Moon Base"])}`), CHATGPT_URL), "chatgpt"), true);
  assert.equal(exporter.hasContentCards(load(t, chatgptChat(`<p>A <button aria-label="Copy">Copy</button></p>`), CHATGPT_URL), "chatgpt"), false);
  assert.equal(exporter.hasContentCards(claude, "gemini"), false);
});

// Gemini, as in tests/content-capture-2026-12.test.js, with an image.
const GEMINI_DOC_CHIP = `<immersive-entry-chip><inline-preview><div class="inline-preview-container"><div class="title-container"><div class="title-wrapper"><div class="title gds-body-l">Orbit Sketch</div></div></div>` +
  `<div class="iframe-wrapper"><div class="doc-preview"><immersive-editor><div class="immersive-editor-container"><div class="immersive-editor markdown stronger"><div contenteditable="true" class="ProseMirror">` +
  `<h1>Sketch</h1><p>The layout:</p><p><img src="blob:https://gemini.google.com/0000-sketch" alt="layout sketch"></p>` +
  `</div></div></div></immersive-editor></div></div></div></inline-preview></immersive-entry-chip>`;

function geminiChat(replyHtml) {
  return `<chat-window><div class="conversation-container"><user-query><div class="query-text"><p class="query-text-line">Hi, I would like to ask for your help to sketch the layout.</p></div></user-query>` +
    `<model-response><message-content><div class="markdown markdown-main-panel"><p>Here it is.</p>` +
    `<div class="attachment-container unknown md-has-block-component"><response-element class="no-md">${replyHtml}</response-element></div></div></message-content></model-response></div></chat-window>`;
}

test("Gemini Canvas document: its images are stored with the HTML export's and shown from there", (t) => {
  const document = load(t, geminiChat(GEMINI_DOC_CHIP), GEMINI_URL);
  const markdown = replies(extract(document, GEMINI_URL))[0];
  assert.match(markdown, /The layout:\n\n\[image: layout sketch\]\n```/);
  const conversation = extract(document, GEMINI_URL, { target: "html" });
  assert.deepEqual(conversation.htmlTokens.images, ["blob:https://gemini.google.com/0000-sketch"]);
  const stored = render(conversation, { images: { "blob:https://gemini.google.com/0000-sketch": { dataUrl: "data:image/png;base64,AAAA" } } });
  assert.match(stored, /<div class="attachment-document">[\s\S]*<img src="data:image\/png;base64,AAAA" alt="layout sketch"/);
  assert.doesNotMatch(stored, /blob:/);
  const plain = render(conversation);
  assert.match(plain, /\[image: layout sketch\]/);
  assert.doesNotMatch(plain, /blob:/);
});

// ------------------------------------------- a previous chat kept hidden

// Live 2026-12-03: after opening another chat from ChatGPT's sidebar, the page
// keeps the previous chat mounted for going back, under an inline
// "display: none !important" in a page marked data-app-shell-active-page="false".
// Its rounds were exported ahead of the chat on screen, and its file card made
// the export read the conversation data for nothing.
const round = (key, question, answer) =>
  `<div data-turn-key="${key}"><div data-chatgpt-search-unit-key="${key}:0:user"><div data-user-message-bubble=""><div class="whitespace-pre-wrap">${question}</div></div></div>` +
  `<div data-chatgpt-search-unit-key="${key}:2:assistant"><div data-markdown-text-style="assistant-message">${answer}</div></div></div>`;

function keptPage(previousHtml, currentHtml) {
  return `<div id="root">` +
    `<div class="contents" data-app-shell-active-page="false"><div class="contents" style="--x: 0px; display: none !important;"><main><div style="display: none !important;">${previousHtml}</div></main></div></div>` +
    `<div class="contents" data-app-shell-active-page="true"><div class="contents"><main><div>${currentHtml}</div></main></div></div></div>`;
}

const PREVIOUS = round("old-1", "Hi, I would like to ask for your help with the notes.", `<p>Here they are.</p>${chatgptFileCard("notes.csv")}`);

test("ChatGPT: a previous chat the page keeps hidden is not exported with the one on screen", (t) => {
  const document = load(t, keptPage(PREVIOUS, round("new-1", "Thanks, please help me plan the trip.", "<p>Here is the plan.</p>")), CHATGPT_URL);
  const conversation = extract(document, CHATGPT_URL);
  assert.deepEqual(conversation.messages.map((message) => [message.role, message.markdown]), [
    ["User", "Thanks, please help me plan the trip."],
    ["Assistant", "Here is the plan."],
  ]);
  assert.equal(exporter.hasContentCards(document, "chatgpt"), false, "the hidden chat's file card does not count");
  // A new chat with nothing in it yet: still none of the previous one.
  const empty = load(t, keptPage(PREVIOUS, ""), CHATGPT_URL);
  assert.deepEqual(extract(empty, CHATGPT_URL).messages, []);
});

test("ChatGPT: the scan collects only the chat on screen", async (t) => {
  const dom = new JSDOM(`<!doctype html><title>T</title>${keptPage(PREVIOUS, round("new-1", "Thanks, please help me plan the trip.", "<p>Here is the plan.</p>"))}`, { url: CHATGPT_URL });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: { scrollHeight: 400, clientHeight: 400, scrollTop: 0 } });
  const collected = await exporter.collectVirtualizedConversation({ document, window: { innerHeight: 400, scrollTo() {} }, delayMs: 0, stableSteps: 2 });
  const conversation = exporter.extractConversation(document, { url: CHATGPT_URL, snapshots: collected.snapshots });
  assert.deepEqual(conversation.messages.map((message) => message.markdown), ["Thanks, please help me plan the trip.", "Here is the plan."]);
});

test("turns hidden by an inline style are left out only when others are shown", (t) => {
  const shown = round("new-1", "Thanks, please help me plan the trip.", "<p>Here is the plan.</p>");
  const hidden = `<div style="display:none">${round("old-1", "Hi, I would like to ask for your help with the notes.", "<p>Here they are.</p>")}</div>`;
  const both = load(t, `<main>${hidden}${shown}</main>`, CHATGPT_URL);
  assert.deepEqual(extract(both, CHATGPT_URL).messages.map((message) => message.markdown), ["Thanks, please help me plan the trip.", "Here is the plan."]);
  const only = load(t, `<main>${hidden}</main>`, CHATGPT_URL);
  assert.equal(extract(only, CHATGPT_URL).messages.length, 2, "a conversation hidden for a moment is still exported");
});

// ------------------------------------- Codex and Gemini re-checks 2026-12-03

test("Claude files: a card of one type never shows a file of another; a name written as the card shows comes first", (t) => {
  const document = load(t, claudeTurn("Hi, I would like to ask for your help with the notes.",
    `${prose("Files:")}${claudeFileCard("notes", "CSV")}${claudeFileCard("a.b", "MD")}${claudeFileCard("plan", "MARKDOWN")}`), CLAUDE_URL);
  const supplements = { claude: [
    claudeFile("notes.md", "markdown", "not the table"),
    claudeFile("ab.md", "markdown", "letters only"),
    claudeFile("a.b.md", "markdown", "as written"),
    claudeFile("plan.md", "markdown", "the plan"),
  ] };
  const reply = replies(extract(document, CLAUDE_URL, { supplements }))[0];
  assert.doesNotMatch(reply, /not the table|letters only/);
  assert.match(reply, /\[Generated file: a\.b\.md\]\n\n```markdown\nas written\n```/);
  // A type written another way ("MARKDOWN" for .md) still matches.
  assert.match(reply, /\[Generated file: plan\.md\]\n\n```markdown\nthe plan\n```/);
});

test("ChatGPT maps: places come from the markers, never from the widget's hints, and undrawn places are added", (t) => {
  const french = (places) => mapWidget(places).replace("Use two fingers to move the map", "Utilisez deux doigts pour déplacer la carte");
  const document = load(t, chatgptChat(`<p>Places:</p>${french([])}<p>More:</p>${french(["Orbit Cafe"])}`), CHATGPT_URL);
  const supplements = { chatgptFiles: [], chatgptMaps: [
    { messageId: "a1", points: [{ name: "Moon Base", address: "1 Crater Road" }] },
    { messageId: "a1", points: [{ name: "Orbit Cafe", address: "1 Ring Street" }, { name: "Orbit Hall", address: "2 Ring Street" }] },
  ] };
  assert.equal(replies(extract(document, CHATGPT_URL, { supplements }))[0], [
    "Places:", "", "[Visual: Map (map)]", "", "- Moon Base: 1 Crater Road", "",
    "More:", "", "[Visual: Map (map)]", "", "- Orbit Cafe: 1 Ring Street", "- Orbit Hall: 2 Ring Street",
  ].join("\n"));
  // Without the data: the drawn names only, and no hint.
  const bare = replies(extract(document, CHATGPT_URL))[0];
  assert.doesNotMatch(bare, /Utilisez/);
  assert.match(bare, /- Orbit Cafe/);
});

test("ChatGPT: a file the user uploaded does not make the export read the site's data", (t) => {
  const upload = `<main><article data-message-author-role="user"><div>${chatgptFileCard("input.md")}<div class="whitespace-pre-wrap">Hi, I would like to ask for your help with this file.</div></div></article>` +
    `<article data-message-author-role="assistant" data-message-id="a1"><div class="markdown prose"><p>Sure.</p></div></article></main>`;
  assert.equal(exporter.hasContentCards(load(t, upload, CHATGPT_URL), "chatgpt"), false);
  assert.equal(exporter.hasContentCards(load(t, chatgptChat(chatgptFileCard("out.md")), CHATGPT_URL), "chatgpt"), true);
});

test("ChatGPT: a kept previous chat in another layout does not hide the one on screen", (t) => {
  const older = `<article data-message-author-role="user"><div class="whitespace-pre-wrap">Old question</div></article>` +
    `<article data-message-author-role="assistant" data-message-id="old"><div class="markdown prose"><p>Old answer</p></div></article>`;
  const document = load(t, keptPage(older, round("new-1", "Thanks, please help me plan the trip.", "<p>Here is the plan.</p>")), CHATGPT_URL);
  assert.deepEqual(extract(document, CHATGPT_URL).messages.map((message) => message.markdown),
    ["Thanks, please help me plan the trip.", "Here is the plan."]);
  // The kept chat in rounds, the one on screen in plain turns (Gemini re-check).
  const turns = `<article data-testid="conversation-turn-1" data-role="user"><div class="whitespace-pre-wrap">Thanks, please help me plan the trip.</div></article>` +
    `<article data-testid="conversation-turn-2" data-role="assistant"><div class="markdown prose"><p>Here is the plan.</p></div></article>`;
  const plain = load(t, keptPage(PREVIOUS, turns), CHATGPT_URL);
  const messages = extract(plain, CHATGPT_URL).messages.map((message) => message.markdown).join(" | ");
  assert.match(messages, /Here is the plan\./);
  assert.doesNotMatch(messages, /Here they are/);
});

test("an inline style that shows the turn in the end does not hide it; a kept chat's streaming is not this one's", (t) => {
  const shown = `<div style="display:none; display:block">${round("r2", "Second question", "<p>Second answer</p>")}</div>`;
  const document = load(t, `<main>${round("r1", "First question", "<p>First answer</p>")}${shown}</main>`, CHATGPT_URL);
  assert.equal(extract(document, CHATGPT_URL).messages.length, 4);
  const streaming = load(t, keptPage(`<div data-is-streaming="true">${PREVIOUS}</div>`, round("new-1", "Thanks, please help me.", "<p>Done.</p>")), CHATGPT_URL);
  assert.ok(!extract(streaming, CHATGPT_URL).warnings.some((warning) => /still being generated/.test(warning)));
  const own = load(t, keptPage(PREVIOUS, `<div data-is-streaming="true">${round("new-1", "Thanks, please help me.", "<p>Done.</p>")}</div>`), CHATGPT_URL);
  assert.ok(extract(own, CHATGPT_URL).warnings.some((warning) => /still being generated/.test(warning)));
});

test("ChatGPT files: a file left out for the budget of stored files says so, not that it is too large", (t) => {
  const document = load(t, chatgptChat(`<p>Files:</p>${chatgptFileCard("chart.png")}`), CHATGPT_URL);
  const supplements = { chatgptMaps: [], chatgptFiles: [chatgptFile("a1", "chart.png", { binary: true, size: 3 * 1024 * 1024, overBudget: true })] };
  const conversation = extract(document, CHATGPT_URL, { supplements, target: "html" });
  const text = new JSDOM(render(conversation)).window.document.body.textContent;
  assert.match(text, /Content not included: the export's limit for the content of artifacts and files was reached\./);
  assert.doesNotMatch(text, /larger than the export reads/);
  assert.ok(conversation.warnings.some((warning) => /^The content of 1 artifact or file was left out: the export's limit/.test(warning)), conversation.warnings.join(" | "));
});

test("HTML: the renderer counts the cards' downloads and texts it wrote and left out", (t) => {
  const document = load(t, chatgptChat(`<p>Files:</p>${chatgptFileCard("notes.md")}${chatgptFileCard("chart.png")}${chatgptFileCard("gone.csv")}`), CHATGPT_URL);
  const supplements = { chatgptMaps: [], chatgptFiles: [
    chatgptFile("a1", "notes.md", { text: "# Notes", language: "markdown" }),
    chatgptFile("a1", "chart.png", { binary: true, dataUrl: "data:image/png;base64,iVBORw0KGgo=" }),
    chatgptFile("a1", "gone.csv", { failed: true }),
  ] };
  const conversation = extract(document, CHATGPT_URL, { supplements, target: "html" });
  const stats = (options) => htmlExport.serializeHtml(conversation, { ...libraries(), exportedAt: "2026-01-01T00:00:00Z", ...options }).stats;
  assert.deepEqual(stats({}), { contentDownloads: 2, contentTexts: 1, contentDownloadsLeftOut: 0, contentTextsLeftOut: 0 });
  assert.deepEqual(stats({ omitContentDownloads: true }), { contentDownloads: 0, contentTexts: 1, contentDownloadsLeftOut: 2, contentTextsLeftOut: 0 });
  assert.deepEqual(stats({ omitContentDownloads: true, omitContentText: true }), { contentDownloads: 0, contentTexts: 0, contentDownloadsLeftOut: 2, contentTextsLeftOut: 1 });
});

// A page whose document scroller moves with window.scrollTo, recording every move.
function scrollingPage(html, top) {
  const dom = new JSDOM(`<!doctype html><title>T</title>${html}`, { url: CHATGPT_URL });
  const scroller = { scrollHeight: 4000, clientHeight: 400, scrollTop: top };
  Object.defineProperty(dom.window.document, "scrollingElement", { configurable: true, value: scroller });
  const scrolls = [];
  const win = { innerHeight: 400, scrollTo: (_x, y) => { scrolls.push(y); scroller.scrollTop = y; } };
  return { dom, document: dom.window.document, win, scrolls };
}

test("the scan stops when the tab opens another conversation, and leaves its scroll position alone", async () => {
  const html = chatgptChat("<p>One.</p>", `<p>Places:</p>${mapWidget(["Orbit Cafe"])}`);
  const scan = (page, shouldStop, extra = {}) => exporter.collectVirtualizedConversation({
    document: page.document, window: page.win, delayMs: 0, stableSteps: 2, restorePosition: true, shouldStop, ...extra,
  });

  // Asked during the scan: it stops at once.
  const early = scrollingPage(html, 1234);
  let asked = 0;
  await assert.rejects(scan(early, () => ++asked > 2), /The conversation scan was stopped\./);
  assert.equal(asked, 3);
  assert.ok(!early.scrolls.includes(1234), `scrolled back: ${early.scrolls.join(", ")}`);
  early.dom.window.close();

  // Another conversation opened while a visual was pictured.
  const picturing = scrollingPage(html, 1234);
  let navigated = false;
  await assert.rejects(scan(picturing, () => navigated, {
    captureVisual: async () => {
      navigated = true;
      return { dataUrl: "data:image/png;base64,iVBORw0KGgo=", width: 480, height: 250 };
    },
  }), /The conversation scan was stopped\./);
  assert.ok(!picturing.scrolls.includes(1234));
  picturing.dom.window.close();

  // Not asked: the scan puts the reader back where they were. Opened during
  // the scan's last wait, noticed only when it would scroll back: it does not.
  const full = scrollingPage(html, 1234);
  let calls = 0;
  await scan(full, () => { calls += 1; return false; });
  assert.equal(full.scrolls.at(-1), 1234);
  full.dom.window.close();
  const late = scrollingPage(html, 1234);
  let lateCalls = 0;
  const collected = await scan(late, () => ++lateCalls >= calls);
  assert.equal(lateCalls, calls);
  assert.ok(collected.snapshots.length > 0);
  assert.notEqual(late.scrolls.at(-1), 1234);
  late.dom.window.close();
});

// ------------------------------------------------------ Claude: shell, pages, Docs

test("Claude: a script in a here-document, a write naming the file alone and cp -n make the file unknown", () => {
  const tool = "create_file";
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const a = `${OUT}/a.md`;
  const b = `${OUT}/b.md`;
  const c = `${OUT}/c.md`;
  const d = `${OUT}/d.md`;
  const data = claudeData([
    prompt("p1", null),
    reply("r1", "p1", [
      use("t1", tool, { path: a, file_text: "a1" }), result("t1", "ok"),
      use("t2", tool, { path: b, file_text: "b1" }), result("t2", "ok"),
      use("t3", tool, { path: c, file_text: "c1" }), result("t3", "ok"),
      use("t3d", tool, { path: d, file_text: "d1" }), result("t3d", "ok"),
      use("t4", "bash_tool", { command: `python3 - <<'EOF'\nfrom pathlib import Path\np = Path("${a}")\np.write_text("a2")\nEOF` }), result("t4", ""),
      use("t5", "bash_tool", { command: `cd ${OUT} && sed -i 's/b1/b2/' b.md` }), result("t5", ""),
      // cp -n keeps an existing target: what c holds is not known to be d's text.
      use("t6", "bash_tool", { command: `cp -n ${d} ${c}` }), result("t6", ""),
      ...present("t7", a), ...present("t8", b), ...present("t9", c),
    ]),
  ]);
  assert.deepEqual(siteContent.claudeVersions(data).map((entry) => entry.text), [null, null, null]);
});

test("Claude: a large insertion is followed", () => {
  const path = `${OUT}/big.txt`;
  const tool = "str_replace_based_edit_tool";
  const lines = Array.from({ length: 145000 }, (_, index) => `l${index}`).join("\n");
  const data = claudeData([
    prompt("p1", null),
    reply("r1", "p1", [
      use("t1", tool, { command: "create", path, file_text: "start\nend" }), result("t1", "ok"),
      use("t2", tool, { command: "insert", path, insert_line: 1, insert_text: lines }), result("t2", "ok"),
      use("t3", "present_files", { filepaths: [path] }), result("t3", "ok"),
    ]),
  ]);
  const text = siteContent.claudeVersions(data)[0].text;
  assert.ok(typeof text === "string" && text.startsWith("start\nl0\nl1\n") && text.endsWith("l144999\nend"));
});

test("Claude: a page's assets are found from its own folder; a print stylesheet stays for print", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const files = new Map([["docs/index.html", ""], ["docs/app.js", "run()"], ["docs/print.css", "p{color:black}"], ["shared/x.css", "a{}"]]);
  const page = inlinePageAssets(
    "<head><link rel=\"stylesheet\" media=\"print\" href=\"./print.css\"><link rel=\"stylesheet\" href=\"../shared/x.css\"></head><body><script src=\"./app.js\"></script></body>",
    files, "docs/index.html");
  assert.match(page, /<style media="print">p\{color:black\}<\/style>/);
  assert.match(page, /<style>a\{\}<\/style>/);
  assert.match(page, /<script>run\(\)<\/script>/);
});

test("Claude Docs: a batch before the export could place the document, an op that wrote nothing, and indented code", () => {
  // Created without the address the export maps it by; changed there by a
  // batch it cannot follow; then updated where it can be placed.
  const unplaced = claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "mcp__Claude_Docs__batch", { container: { kind: "project", create: { name: "Brief", doc: { blocks: {}, markdown: "A\n\nB" } } }, batch: [] }),
    result("t1", JSON.stringify({ acks: [{ id: "node-1", session: "s1", xml: "<doc><p id='.1'>A</p><p id='.2'>B</p></doc>" }] })),
    use("t2", "mcp__Claude_Docs__batch", { container: { kind: "project", id: ARTIFACT }, batch: [{ op: "replace" }] }),
    result("t2", JSON.stringify({ ok: true })),
    ...updateDoc("t3", [{ op: "insert", side: "after", target: { kind: "blocks", ids: ["s1.2"] }, source: { as: "markdown", from: { content: "C" } } }], "<doc><p id='.1'>C</p></doc>"),
  ])]);
  assert.deepEqual(siteContent.claudeVersions(unplaced).map((entry) => entry.text), [null]);

  const nothing = claudeData([prompt("p1", null), reply("r1", "p1", [
    ...createDoc("t1", "A\n\nB\n\nC"),
    ...updateDoc("t2", [{ op: "insert", side: "after", target: { kind: "blocks", ids: ["s1.3"] }, source: { as: "markdown", from: { content: "D" } } }], "<doc/>"),
  ])]);
  assert.equal(siteContent.claudeVersions(nothing)[0].text, null);

  const { splitMarkdownBlocks } = siteContent.__internals;
  assert.deepEqual(splitMarkdownBlocks("Intro\n\n    code one\n    code two"), ["Intro", "    code one\n    code two"]);
});

// ------------------------------------------------- Codex final pass 2026-12-03

test("Claude: a copy after a cd goes where the cd went; without a known folder the file is unknown", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const report = `${OUT}/report.md`;
  const draft = "/home/claude/revised.md";
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "first draft" }), result("t1", "ok"),
    use("t2", "create_file", { path: draft, file_text: "second draft" }), result("t2", "ok"),
    use("t3", "bash_tool", { command }), result("t3", ""),
    ...present("t4", report),
  ])]);
  const text = (command) => siteContent.claudeVersions(data(command))[0].text;
  assert.equal(text(`cd ${OUT} && cp ${draft} report.md`), "second draft");
  assert.equal(text(`cd ${OUT}/sub && cp ${draft} ../report.md`), "second draft");
  assert.equal(text(`cp /tmp/a.md /tmp/report.md ${OUT}/`), null, "several files into a folder: not followed");
  assert.equal(text(`cp ${draft} report.md`), null, "which report.md is not known");
  assert.equal(text(`cd ~ && cp ${draft} report.md`), null);
});

test("Claude: a copy that may not run (after ||, a test or in an if) leaves its target unknown", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const report = `${OUT}/report.md`;
  const template = "/home/claude/template.md";
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "the report" }), result("t1", "ok"),
    use("t2", "create_file", { path: template, file_text: "the template" }), result("t2", "ok"),
    use("t3", "bash_tool", { command }), result("t3", ""),
    ...present("t4", report),
  ])]);
  const text = (command) => siteContent.claudeVersions(data(command))[0].text;
  assert.equal(text(`test -f ${report} || cp ${template} ${report}`), null);
  assert.equal(text(`[ -f ${report} ] && cp ${template} ${report}`), null);
  assert.equal(text(`if [ ! -f ${report} ]; then cp ${template} ${report}; fi`), null);
  assert.equal(text(`ls ${OUT} ||\ncp ${template} ${report}`), null);
  assert.equal(text(`mkdir -p ${OUT} && cp ${template} ${report}`), "the template");
});

test("Claude: checking a file's syntax does not make it unknown; writing to it does", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const app = `${OUT}/app.js`;
  const json = `${OUT}/data.json`;
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: app, file_text: "run()" }), result("t1", "ok"),
    use("t2", "create_file", { path: json, file_text: "{}" }), result("t2", "ok"),
    use("t3", "bash_tool", { command }), result("t3", ""),
    ...present("t4", app), ...present("t5", json),
  ])]);
  const texts = (command) => siteContent.claudeVersions(data(command)).map((entry) => entry.text);
  assert.deepEqual(texts(`node --check ${app} && python3 -m json.tool ${json} > /dev/null`), ["run()", "{}"]);
  assert.deepEqual(texts(`cd ${OUT} && node -c app.js 2>&1 && python -m py_compile data.json`), ["run()", "{}"]);
  assert.deepEqual(texts(`python3 -m json.tool ${json} ${json}`), ["run()", null]);
  // Running a script reads it; a script that names the other file may write it.
  assert.deepEqual(texts(`node ${app}`), ["run()", "{}"]);
  assert.deepEqual(texts(`sed -i 's/run/go/' ${app}`), [null, "{}"]);
});

test("ChatGPT maps: every branch of a business drawn under one name is listed", (t) => {
  const document = load(t, chatgptChat(`<p>Coffee:</p>${mapWidget(["Starbucks", "Starbucks", "Starbucks", "Orbit Cafe"])}`), CHATGPT_URL);
  const supplements = { chatgptFiles: [], chatgptMaps: [
    { messageId: "a1", points: [
      { name: "Starbucks", address: "1 King Street" },
      { name: "Orbit Cafe", address: "1 Ring Street" },
      { name: "Starbucks", address: "2 Queen Street" },
      { name: "Starbucks", address: "3 George Street" },
      { name: "Starbucks", address: "3 George Street" },
    ] },
  ] };
  assert.equal(replies(extract(document, CHATGPT_URL, { supplements }))[0], [
    "Coffee:", "", "[Visual: Map (map)]", "",
    "- Starbucks: 1 King Street", "- Starbucks: 2 Queen Street", "- Starbucks: 3 George Street", "- Orbit Cafe: 1 Ring Street",
  ].join("\n"));
});

test("Claude: a web page's modules that import its other files are linked for the replay, and stay readable as text", () => {
  const files = [
    { as: "index.html", content: "<html><body><div id=\"chart\"></div><script type=\"module\" src=\"js/app.js\"></script><script type=\"module\">import { size } from \"./util.js\"; console.log(size);</script></body></html>" },
    { as: "js/app.js", content: "import { draw } from \"./chart.js\";\nimport data from \"../data.json\" with { type: \"json\" };\ndraw(import(\"./lazy.js\"), data);" },
    { as: "js/chart.js", content: "import { size } from '../util.js';\nexport function draw() { return size; }" },
    { as: "js/lazy.js", content: "export default 1;" },
    { as: "util.js", content: "export const size = 2; // it's ü" },
    { as: "data.json", content: "{\"a\": 1}" },
  ];
  const data = claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "mcp__Artifacts__publish_files", { slug: "page-2", title: "Chart", files }),
    result("t1", JSON.stringify({ slug: "page-2" })),
  ])]);
  const [version] = siteContent.claudeVersions(data);
  // The text (Markdown, the page's source) keeps the imports as written.
  assert.match(version.text, /<script type="module">import \{ draw \} from "\.\/chart\.js";/);
  assert.doesNotMatch(version.text, /importmap|cmx-file|data:text\/javascript/);
  // The page that runs has an import map with each of the artifact's
  // modules once, under its own name, and the imports use those names.
  const importMap = (page) => {
    const found = /<script type="importmap">([\s\S]*?)<\/script>/.exec(page);
    assert.ok(found, "an import map");
    const decoded = {};
    for (const [name, address] of Object.entries(JSON.parse(found[1]).imports)) {
      const parts = /^data:([^;,]+);base64,(.*)$/.exec(address);
      assert.ok(parts, address);
      decoded[name] = { type: parts[1], text: Buffer.from(parts[2], "base64").toString("utf8") };
    }
    return decoded;
  };
  const map = importMap(version.runText);
  assert.deepEqual(Object.keys(map).sort(), ["cmx-file/data.json", "cmx-file/js/app.js", "cmx-file/js/chart.js", "cmx-file/js/lazy.js", "cmx-file/util.js"]);
  assert.deepEqual(map["cmx-file/js/chart.js"], { type: "text/javascript", text: "import { size } from 'cmx-file/util.js';\nexport function draw() { return size; }" });
  assert.deepEqual(map["cmx-file/util.js"], { type: "text/javascript", text: "export const size = 2; // it's ü" });
  assert.deepEqual(map["cmx-file/js/lazy.js"], { type: "text/javascript", text: "export default 1;" });
  assert.deepEqual(map["cmx-file/data.json"], { type: "application/json", text: "{\"a\": 1}" });
  // A module the page loads by its src goes by its name too.
  assert.ok(version.runText.includes("<script type=\"module\">import \"cmx-file/js/app.js\";</script>"), version.runText);
  assert.deepEqual(map["cmx-file/js/app.js"], { type: "text/javascript", text: "import { draw } from \"cmx-file/js/chart.js\";\nimport data from \"cmx-file/data.json\" with { type: \"json\" };\ndraw(import(\"cmx-file/js/lazy.js\"), data);" });
  assert.ok(version.runText.includes("<script type=\"module\">import { size } from \"cmx-file/util.js\"; console.log(size);</script>"));
  assert.ok(version.runText.indexOf("<script type=\"importmap\">") < version.runText.indexOf("<script type=\"module\">"), "the map comes first");

  const { inlinePageAssets } = siteContent.__internals;
  // A cycle does not loop: each module is in the map once.
  const cycle = new Map([["a.js", "import \"./b.js\";"], ["b.js", "import \"./a.js\";"]]);
  const cyclic = importMap(inlinePageAssets("<script type=\"module\" src=\"a.js\"></script>", cycle, "index.html", { linkModules: true }));
  assert.deepEqual(cyclic, {
    "cmx-file/a.js": { type: "text/javascript", text: "import \"cmx-file/b.js\";" },
    "cmx-file/b.js": { type: "text/javascript", text: "import \"cmx-file/a.js\";" },
  });
  // The page's own import map takes the entries; a file it does not have
  // stays as written.
  const own = "<script type=\"importmap\">{\"imports\":{\"three\":\"https://cdn.example/three.js\"}}</script>" +
    "<script type=\"module\">import \"three\"; import \"./b.js\"; import \"./missing.js\";</script>";
  const merged = inlinePageAssets(own, new Map([["b.js", "export {};"]]), "index.html", { linkModules: true });
  assert.equal(merged.match(/type="importmap"/g).length, 1);
  const imports = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(merged)[1]).imports;
  assert.equal(imports.three, "https://cdn.example/three.js");
  assert.match(imports["cmx-file/b.js"], /^data:text\/javascript;base64,/);
  assert.ok(merged.includes("import \"three\"; import \"cmx-file/b.js\"; import \"./missing.js\";"));
  // Without anything to link, there is no second copy.
  const plain = claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "mcp__Artifacts__publish_files", { slug: "page-3", title: "Plain", files: [{ as: "index.html", content: "<p>Hi</p>" }] }),
    result("t1", JSON.stringify({ slug: "page-3" })),
  ])]);
  assert.equal(siteContent.claudeVersions(plain)[0].runText, undefined);
});

test("Claude artifacts: a web page's linked copy reaches the HTML export's content item", (t) => {
  const id = "00000000-0000-4000-8000-0000000000b9";
  const link = `https://claude.ai/code/artifact/${id}`;
  const card = `<div data-cds="Card" data-file-row-card=""><div data-cds-card-body="">` +
    `<span data-cds="CardLink" role="button" tabindex="0" data-opens-artifact="${link}" data-testid="frame-card-open" aria-label="View Chart">Chart</span></div></div>`;
  const document = load(t, claudeTurn("Thanks, please help me make a chart page.", `${prose("Done.")}${card}`), CLAUDE_URL);
  const page = { messageId: "r1", turnKey: TURN, kind: "page", id, name: "index.html", title: "Chart", language: "html",
    text: "<p>Chart</p><script type=\"module\">import \"./chart.js\";</script>", runText: "<p>Chart</p><script type=\"module\">import \"data:,x\";</script>" };
  const items = extract(document, CLAUDE_URL, { supplements: { claude: [page] }, target: "html" }).htmlTokens.items.filter((item) => item && item.type === "content");
  assert.equal(items.length, 1);
  assert.equal(items[0].runnable, true);
  assert.equal(items[0].runText, page.runText);
  assert.equal(items[0].text, page.text);
});

// ------------------------------------------------ Gemini final pass 2026-12-03

test("Claude: a copy of several files (a pattern, a folder) leaves the files in its target folder unknown", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const report = `${OUT}/report.md`;
  const keep = "/home/claude/keep.md";
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "v1" }), result("t1", "ok"),
    use("t2", "create_file", { path: keep, file_text: "kept" }), result("t2", "ok"),
    use("t3", "bash_tool", { command }), result("t3", ""),
    ...present("t4", report), ...present("t5", keep),
  ])]);
  const texts = (command) => siteContent.claudeVersions(data(command)).map((entry) => entry.text);
  assert.deepEqual(texts(`cp /home/claude/*.md ${OUT}/`), [null, "kept"]);
  assert.deepEqual(texts(`cp -r /home/claude/out/. ${OUT}/`), [null, "kept"]);
  assert.deepEqual(texts(`cp -r /home/claude/out ${OUT}`), [null, "kept"]);
  assert.deepEqual(texts(`cp "$HOME/report.md" ${OUT}/`), [null, "kept"]);
  assert.deepEqual(texts(`mv /home/claude/*.md ${OUT}/`), [null, null]);
  assert.deepEqual(texts(`cp ${report} /home/claude/backup.md`), ["v1", "kept"], "a plain copy elsewhere changes neither");
});

test("a card whose text is longer than the export keeps for one card is named in the warnings", (t) => {
  const document = load(t, chatgptChat(`<p>Data:</p>${chatgptFileCard("big.csv")}`), CHATGPT_URL);
  const supplements = { chatgptMaps: [], chatgptFiles: [chatgptFile("a1", "big.csv", { text: "x".repeat(2 * 1024 * 1024 + 1), language: "csv" })] };
  for (const target of ["markdown", "html"]) {
    const conversation = extract(document, CHATGPT_URL, { supplements, target });
    assert.ok(conversation.warnings.includes("The content of 1 artifact or file was left out: it is more than 2 MB of text, the most the export keeps for one card."),
      `${target}: ${conversation.warnings.join(" | ")}`);
  }
  assert.match(replies(extract(document, CHATGPT_URL, { supplements }))[0], /\(Content not included: 2 MB of text\.\)|\(Content not included: [\d.]+ MB of text\.\)/);
});

// ---------------------------------- Codex re-check of the final pass 2026-12-03

test("Claude: a copy to a known file without an extension (LICENSE) goes to that file, not into a folder", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const license = `${OUT}/LICENSE`;
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: license, file_text: "old terms" }), result("t1", "ok"),
    use("t2", "create_file", { path: "/home/claude/license.txt", file_text: "new terms" }), result("t2", "ok"),
    use("t3", "bash_tool", { command }), result("t3", ""),
    ...present("t4", license),
  ])]);
  const text = (command) => siteContent.claudeVersions(data(command))[0].text;
  assert.equal(text(`cp /home/claude/license.txt ${license}`), "new terms");
  assert.equal(text(`cp /home/claude/license.txt ${OUT}/LICENSE2`), "old terms", "an unknown name is a folder");
});

test("Claude: rsync into a folder leaves the files there unknown, and other files as they were", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const report = `${OUT}/report.md`;
  const keep = "/home/claude/keep.md";
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "v1" }), result("t1", "ok"),
    use("t2", "create_file", { path: keep, file_text: "kept" }), result("t2", "ok"),
    use("t3", "bash_tool", { command }), result("t3", ""),
    ...present("t4", report), ...present("t5", keep),
  ])]);
  const texts = (command) => siteContent.claudeVersions(data(command)).map((entry) => entry.text);
  assert.deepEqual(texts(`rsync -a /home/claude/drafts/ ${OUT}/`), [null, "kept"]);
  assert.deepEqual(texts(`rsync -av /home/claude/drafts/ "${OUT}" > /dev/null 2>&1`), [null, "kept"]);
  assert.deepEqual(texts(`rsync -a /home/claude/drafts/ /tmp/backup/`), ["v1", "kept"]);
});

test("Claude: a copy behind a grep or a test may not run; one on the next line after such a guard does", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const report = `${OUT}/report.md`;
  const template = "/home/claude/template.md";
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "the report" }), result("t1", "ok"),
    use("t2", "create_file", { path: template, file_text: "the template" }), result("t2", "ok"),
    use("t3", "bash_tool", { command }), result("t3", ""),
    ...present("t4", report),
  ])]);
  const text = (command) => siteContent.claudeVersions(data(command))[0].text;
  assert.equal(text(`grep -q DRAFT ${template} && cp ${template} ${report}`), null);
  assert.equal(text(`test -d ${OUT} || mkdir -p ${OUT}\ncp ${template} ${report}`), "the template");
  assert.equal(text(`grep -c DRAFT ${template}\nmkdir -p ${OUT} && cp ${template} ${report}`), "the template", "the grep guards only its own line");
  assert.equal(text(`while read line; do\ncp ${template} ${report}\ndone < list.txt`), null);
  assert.equal(text(`if [ -f ${report} ]; then echo found; fi\ncp ${template} ${report}`), "the template", "after fi it runs");
});

test("Claude: a syntax check inside an if keeps the file known", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const app = `${OUT}/app.js`;
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: app, file_text: "run()" }), result("t1", "ok"),
    use("t2", "bash_tool", { command }), result("t2", ""),
    ...present("t3", app),
  ])]);
  const text = (command) => siteContent.claudeVersions(data(command))[0].text;
  assert.equal(text(`if node --check ${app} >/dev/null 2>&1; then echo OK; fi`), "run()");
  assert.equal(text(`if node ${app} > ${app}.log; then echo OK; fi`), "run()", "running it reads it");
  assert.equal(text(`if sed -i 's/run/go/' ${app}; then echo OK; fi`), null);
});

// --------------------------- Codex second re-check of the final pass 2026-12-03

test("Claude: a guard continued with a backslash, or ending a pipeline, still guards the copy", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const report = `${OUT}/report.md`;
  const template = "/home/claude/template.md";
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "the report" }), result("t1", "ok"),
    use("t2", "create_file", { path: template, file_text: "the template" }), result("t2", "ok"),
    use("t3", "bash_tool", { command }), result("t3", ""),
    ...present("t4", report),
  ])]);
  const text = (command) => siteContent.claudeVersions(data(command))[0].text;
  assert.equal(text(`test -d ${OUT} || \\\ncp ${template} ${report}`), null);
  assert.equal(text(`cat ${template} | grep -q DRAFT && cp ${template} ${report}`), null);
  assert.equal(text(`cp ${template} \\\n  ${report}`), "the template", "a copy over two lines is followed");
  assert.equal(text(`grep -c DRAFT ${template} | head -1 && cp ${template} ${report}`), null, "with pipefail any command of a pipeline decides");
  assert.equal(text(`grep -Eq 'READY|FINAL' /tmp/status && cp ${template} ${report}`), null, "a | in quotes");
  assert.equal(text(`cat ${template} | wc -l && cp ${template} ${report}`), "the template");
});

test("Claude: after a cd that may not run, the folder of a relative copy is unknown", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const report = `${OUT}/report.md`;
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "the report" }), result("t1", "ok"),
    use("t2", "create_file", { path: "/tmp/new.md", file_text: "new" }), result("t2", "ok"),
    use("t3", "bash_tool", { command }), result("t3", ""),
    ...present("t4", report),
  ])]);
  const text = (command) => siteContent.claudeVersions(data(command))[0].text;
  assert.equal(text(`cd ${OUT}\nif test -d /tmp/staging; then cd /tmp/staging; fi\ncp /tmp/new.md report.md`), null);
  assert.equal(text(`cd ${OUT}\n[ -d /tmp/staging ] && cd /tmp/staging\ncp /tmp/new.md report.md`), null);
  assert.equal(text(`cd /tmp/staging\ncd ${OUT}\ncp /tmp/new.md report.md`), "new");
});

test("Claude: a copy into a folder the export knows files in goes into it, whatever the file's name", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const license = `${OUT}/LICENSE`;
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: license, file_text: "old terms" }), result("t1", "ok"),
    use("t2", "create_file", { path: "/home/claude/LICENSE", file_text: "new terms" }), result("t2", "ok"),
    use("t3", "bash_tool", { command }), result("t3", ""),
    ...present("t4", license),
  ])]);
  const text = (command) => siteContent.claudeVersions(data(command))[0].text;
  assert.equal(text(`cp /home/claude/LICENSE ${OUT}`), "new terms");
  assert.equal(text(`cd /mnt/user-data && cp /home/claude/LICENSE outputs`), "new terms");
});

test("Claude: a copy's output redirections are not its operands, and the files they write are unknown", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const report = `${OUT}/report.md`;
  const changes = `${OUT}/changes.txt`;
  const keep = "/home/claude/keep.md";
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "v1" }), result("t1", "ok"),
    use("t2", "create_file", { path: changes, file_text: "old list" }), result("t2", "ok"),
    use("t3", "create_file", { path: keep, file_text: "kept" }), result("t3", "ok"),
    use("t4", "bash_tool", { command }), result("t4", ""),
    ...present("t5", report), ...present("t6", changes), ...present("t7", keep),
  ])]);
  const texts = (command) => siteContent.claudeVersions(data(command)).map((entry) => entry.text);
  assert.deepEqual(texts(`cp -v /home/claude/*.md ${OUT}/ >/dev/null`), [null, null, "kept"]);
  assert.deepEqual(texts(`rsync -avi /home/claude/build/ ${OUT}/site/ > ${changes}`), ["v1", null, "kept"]);
  assert.deepEqual(texts(`cp ${keep} ${report} 2>/dev/null`), ["kept", "old list", "kept"]);
  assert.deepEqual(texts(`cp -v ${keep} ${report} >> ${changes} 2>&1`), ["kept", null, "kept"]);
});

test("Claude: module linking skips commented-out scripts, links the page's own import map, and takes names with spaces", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const mapOf = (page) => JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(page)[1]);
  const decode = (address) => Buffer.from(address.replace(/^data:[^;,]+;base64,/, ""), "base64").toString("utf8");
  // The map goes before the first script that runs, not into a comment.
  const commented = inlinePageAssets("<!-- <script src=\"old.js\"></script> <script type=\"importmap\">{}</script> --><script type=\"module\">import \"./chart.js\";</script>",
    new Map([["chart.js", "export {};"]]), "index.html", { linkModules: true });
  assert.ok(commented.indexOf("<script type=\"importmap\">{\"imports\"") > commented.indexOf("-->"), commented);
  assert.ok(commented.includes("<!-- <script src=\"old.js\"></script> <script type=\"importmap\">{}</script> -->"), "the comment is left as it was");
  // The page's own map: a name for one of its files becomes that file.
  const files = new Map([
    ["js/chart.js", "import \"util\"; import \"./helper.js\"; import \"d3\";"],
    ["js/helper.js", "export {};"],
    ["util.js", "export const u = 1;"],
    ["lib/x.js", "export const x = 1;"],
    ["data/Sales Summary.json", "{\"total\": 3}"],
  ]);
  const own = "<script type=\"importmap\">{\"imports\":{\"chart\":\"./js/chart.js\",\"lib/\":\"./lib/\",\"cdn\":\"https://cdn.example/x.js\",\"bare\":\"util.js\"},\"scopes\":{\"./js/\":{\"util\":\"./util.js\",\"d3\":\"https://cdn.example/d3.js\"}}}</script>" +
    "<script type=\"module\">import \"chart\"; import \"cdn\"; import \"lib/x.js\"; import sales from \"./data/Sales Summary.json\" with { type: \"json\" };</script>";
  const linked = inlinePageAssets(own, files, "index.html", { linkModules: true });
  const map = mapOf(linked);
  // In the replay no scope applies (the modules are data: addresses), so a
  // name a scope maps is replaced in the module of that scope.
  assert.equal(decode(map.imports.chart), "import \"cmx-file/util.js\"; import \"cmx-file/js/helper.js\"; import \"https://cdn.example/d3.js\";");
  // A name for one of the artifact's files is linked, also under a folder
  // key ("lib/"); a name for a web address stays (the page's imports apply
  // in the replay).
  assert.ok(linked.includes("import \"cmx-file/js/chart.js\"; import \"cdn\"; import \"cmx-file/lib/x.js\";"), linked);
  assert.equal(map.imports["lib/"], "./lib/", "a folder stays as written");
  assert.equal(map.imports.cdn, "https://cdn.example/x.js");
  assert.equal(map.imports.bare, "util.js", "not an address a browser takes, so left as written");
  assert.equal(map.scopes["./js/"].util, "./util.js");
  assert.equal(decode(map.imports["cmx-file/data/Sales%20Summary.json"]), "{\"total\": 3}");
  assert.match(map.imports["cmx-file/data/Sales%20Summary.json"], /^data:application\/json;base64,/);
  assert.ok(linked.includes("import sales from \"cmx-file/data/Sales%20Summary.json\" with { type: \"json\" };"));
  assert.equal(linked.match(/type="importmap"/g).length, 1);
  // Without linking, the page is as written.
  assert.equal(inlinePageAssets(own, files, "index.html"), own);
});

// ------------------------------ Codex confirmation of the re-check 2026-12-03

test("Claude: redirections against a word, in a cd or into a variable, and piped rsync and copies", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const report = `${OUT}/report.md`;
  const keep = "/home/claude/keep.md";
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "v1" }), result("t1", "ok"),
    use("t2", "create_file", { path: keep, file_text: "kept" }), result("t2", "ok"),
    use("t3", "create_file", { path: "/tmp/new.md", file_text: "new" }), result("t3", "ok"),
    use("t4", "bash_tool", { command }), result("t4", ""),
    ...present("t5", report), ...present("t6", keep),
  ])]);
  const texts = (command) => siteContent.claudeVersions(data(command)).map((entry) => entry.text);
  assert.deepEqual(texts(`cp /tmp/new.md ${report}>/dev/null`), ["new", "kept"]);
  assert.deepEqual(texts(`cd ${OUT}\nif test -d /tmp; then cd /tmp 2>/dev/null; fi\ncp /tmp/new.md report.md`), [null, "kept"]);
  assert.deepEqual(texts(`rsync -av /tmp/staging/ ${OUT}/ | tee /tmp/sync.log`), [null, "kept"]);
  assert.deepEqual(texts(`cp -v /tmp/new.md ${report} | tee -a /tmp/copy.log`), ["new", "kept"]);
  assert.deepEqual(texts(`LOG=${OUT}/changes.txt\ncp -v /tmp/new.md /tmp/x.md >> "$LOG"`), [null, null], "a redirection into a variable may write any file");
  assert.deepEqual(texts(`cp -v /tmp/new.md /tmp/x.md | tee "$LOG"`), [null, null]);
  assert.deepEqual(texts(`cd ${OUT}\ncd "$DIR"\ncp /tmp/new.md report.md`), [null, "kept"], "a cd into a variable");
  assert.deepEqual(texts(`cd ${OUT} | cat\ncp /tmp/new.md report.md`), [null, "kept"], "a cd in a pipeline runs in its own shell");
  assert.deepEqual(texts("cat > /tmp/run.sh <<'EOF'\necho done > \"$LOG\"\nEOF"), ["v1", "kept"], "a here-document's text is not a command");
  // In quotes, ">" and "|" are text (a check run with node -e or python3 -c).
  assert.deepEqual(texts("node -e \"['a', 'b'].forEach(f => { if (f.length > 0) console.log(f) })\""), ["v1", "kept"]);
  assert.deepEqual(texts("python3 -c 'import sys; print(1 if len(sys.argv) > 0 else 0)' | head -1"), ["v1", "kept"]);
  assert.deepEqual(texts("echo \"copied > $OUT\" && cp /tmp/new.md /tmp/y.md"), ["v1", "kept"]);
  assert.deepEqual(texts("echo \"copied | moved > $OUT\""), ["v1", "kept"], "a | in quotes does not split the command");
});

test("Claude: a copy into . or .. goes into that folder; a continued name stays one word", () => {
  const present = (id, path) => [use(id, "present_files", { filepaths: [path] }), result(id, "ok")];
  const license = `${OUT}/LICENSE`;
  const report = `${OUT}/quarterly-financial-report.md`;
  const data = (command) => claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: license, file_text: "old terms" }), result("t1", "ok"),
    use("t2", "create_file", { path: report, file_text: "old report" }), result("t2", "ok"),
    use("t3", "create_file", { path: "/tmp/LICENSE", file_text: "new terms" }), result("t3", "ok"),
    use("t4", "create_file", { path: "/tmp/q.md", file_text: "new report" }), result("t4", "ok"),
    use("t5", "bash_tool", { command }), result("t5", ""),
    ...present("t6", license), ...present("t7", report),
  ])]);
  const texts = (command) => siteContent.claudeVersions(data(command)).map((entry) => entry.text);
  assert.deepEqual(texts(`[ -d /tmp/staging ] && cd /tmp/staging\ncp /tmp/LICENSE .`), [null, "old report"]);
  assert.deepEqual(texts(`cd ${OUT}/sub && cp /tmp/LICENSE ..`), ["new terms", "old report"]);
  assert.deepEqual(texts(`cp /tmp/q.md ${OUT}/quarterly-financial-\\\nreport.md`), ["old terms", "new report"]);
});

test("Claude: module linking reads %20 in addresses and leaves commented-out deferred scripts alone", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const files = new Map([["data/Sales Summary.json", "{}"], ["old.js", "document.body.textContent = 'legacy';"], ["app.js", "document.body.textContent = 'current';"]]);
  const page = inlinePageAssets("<!-- <script defer src=\"old.js\"></script> --><script defer src=\"app.js\"></script>" +
    "<script type=\"module\">const data = await import(\"./data/Sales%20Summary.json\", { with: { type: \"json\" } });</script></body>", files, "index.html", { linkModules: true });
  assert.ok(page.startsWith("<!-- <script defer src=\"old.js\"></script> -->"), page);
  assert.doesNotMatch(page, /legacy/);
  const deferred = /<script defer src="data:text\/javascript;base64,([^"]+)"><\/script>/.exec(page);
  assert.ok(deferred, page);
  assert.match(Buffer.from(deferred[1], "base64").toString("utf8"), /current/);
  assert.ok(page.includes("import(\"cmx-file/data/Sales%20Summary.json\""), page);
  const classic = inlinePageAssets("<script>import(\"./data/Sales Summary.json\", { with: { type: \"json\" } });</script>", files, "index.html", { linkModules: true });
  assert.ok(classic.includes("import(\"cmx-file/data/Sales%20Summary.json\""), classic);
  // The text (Markdown) keeps the commented-out script as written too.
  assert.doesNotMatch(inlinePageAssets("<!-- <script src=\"old.js\"></script> -->", files), /legacy/);
});

// ------------------------------ Codex final confirmation 2026-12-03

// A reply that writes report.md (v1), /tmp/revised.md (v2) and keep.md, runs
// one shell command, then presents the report and keep.md (and any others).
function shellCase(command, options = {}) {
  const report = `${OUT}/report.md`;
  const extra = options.files || [];
  const data = claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "v1" }), result("t1", "ok"),
    use("t2", "create_file", { path: "/tmp/revised.md", file_text: "v2" }), result("t2", "ok"),
    use("t3", "create_file", { path: "/home/claude/keep.md", file_text: "kept" }), result("t3", "ok"),
    ...extra.flatMap(([path, text], at) => [use(`f${at}`, "create_file", { path, file_text: text }), result(`f${at}`, "ok")]),
    use("t4", "bash_tool", { command }), result("t4", options.error ? "exit status 1" : "", options.error ? { is_error: true } : {}),
    use("t5", "present_files", { filepaths: [report, "/home/claude/keep.md", ...extra.map(([path]) => path)] }), result("t5", "ok"),
  ])]);
  return siteContent.claudeVersions(data).map((entry) => entry.text);
}

test("Claude: a copy in a command that failed, or behind a command that may fail, may not have run", () => {
  const report = `${OUT}/report.md`;
  assert.deepEqual(shellCase(`cp /tmp/revised.md ${report} && python3 verify.py`, { error: true }), [null, "kept"]);
  assert.deepEqual(shellCase(`cp /tmp/revised.md ${report} && python3 verify.py`), ["v2", "kept"]);
  assert.deepEqual(shellCase(`python3 verify.py && cp /tmp/revised.md ${report} || true`), [null, "kept"]);
  assert.deepEqual(shellCase(`set -o pipefail\ngrep DRAFT ${report} |\n  wc -l && cp /tmp/revised.md ${report}`), [null, "kept"]);
  assert.deepEqual(shellCase(`python3 verify.py &&\n  cp /tmp/revised.md ${report}`), [null, "kept"]);
  // Commands that do not fail as used here, and ";" (the next runs anyway).
  assert.deepEqual(shellCase(`mkdir -p ${OUT} && cd ${OUT} && cp /tmp/revised.md report.md && echo done`), ["v2", "kept"]);
  assert.deepEqual(shellCase(`cat ${report} | head -3 && cp /tmp/revised.md ${report}`), ["v2", "kept"]);
  assert.deepEqual(shellCase(`ls /tmp/validation.ok >/dev/null 2>&1 && cp /tmp/revised.md ${report} || echo 'Keeping draft'`), [null, "kept"], "ls also tests that a file is there");
  assert.deepEqual(shellCase(`python3 verify.py; cp /tmp/revised.md ${report}`), ["v2", "kept"]);
  assert.deepEqual(shellCase(`if [ -f ${report} ]; then echo found; fi && cp /tmp/revised.md ${report}`), ["v2", "kept"]);
});

test("Claude: a copy of several files leaves the files in its target folder unknown; an option it does not know, every file", () => {
  assert.deepEqual(shellCase(`cp /tmp/build/*.md /tmp/build/*.csv ${OUT}/`), [null, "kept"]);
  assert.deepEqual(shellCase(`cp /tmp/revised.md /tmp/notes.md ${OUT}/`), [null, "kept"]);
  assert.deepEqual(shellCase(`mv /tmp/notes.md /home/claude/other.md ${OUT}/`), [null, null], "a move takes them from their folders");
  assert.deepEqual(shellCase(`cp -t ${OUT} /tmp/revised.md`), [null, null]);
  assert.deepEqual(shellCase(`cp --backup /tmp/revised.md ${OUT}/report.md`), [null, null]);
  assert.deepEqual(shellCase(`cp -v /tmp/revised.md ${OUT}/report.md`), ["v2", "kept"]);
});

test("Claude: a comment or a here-document's first line does not hide a cd", () => {
  assert.deepEqual(shellCase(`cd ${OUT}\ncd /tmp # edit the scratch copy\ncp /tmp/revised.md report.md`), ["v1", "kept"]);
  assert.deepEqual(shellCase(`cd ${OUT}\ncd /tmp && cat > scratch.md <<'EOF'\nnotes\nEOF\ncp /tmp/revised.md report.md`), ["v1", "kept"]);
  assert.deepEqual(shellCase(`cd ${OUT} # outputs\ncp /tmp/revised.md report.md`), ["v2", "kept"]);
  assert.deepEqual(shellCase(`cd ${OUT}\necho "step #2" && cp /tmp/revised.md report.md`), ["v2", "kept"], "a # in quotes is text");
  assert.deepEqual(shellCase(`cd ${OUT}\ncat <<<"text"\ncp /tmp/revised.md report.md`), ["v2", "kept"], "a here-string is not a here-document");
  // A copy in a here-document's script is not followed, so its target is unknown.
  assert.deepEqual(shellCase(`bash <<'EOF'\ncp /tmp/revised.md ${OUT}/report.md\nEOF`), [null, "kept"]);
});

test("Claude: a name with an escaped space is one word; a | after an emoji splits the pipeline there", () => {
  const sales = `${OUT}/Sales Summary.md`;
  const files = [[sales, "old"]];
  assert.deepEqual(shellCase(`cd ${OUT}\nprintf updated > Sales\\ Summary.md`, { files }), ["v1", "kept", null]);
  assert.deepEqual(shellCase(`cd ${OUT}\nprintf updated | tee Sales\\ Summary.md`, { files }), ["v1", "kept", null]);
  assert.deepEqual(shellCase(`cp /tmp/revised.md ${OUT}/Sales\\ Summary.md`, { files }), ["v1", "kept", "v2"]);
  assert.deepEqual(shellCase(`LOG=${OUT}/report.md\necho \u{1F680} | tee -a "$LOG"`), [null, null]);
  assert.deepEqual(shellCase(`echo \u{1F680} | tee /tmp/log.txt && cp /tmp/revised.md ${OUT}/report.md`), ["v2", "kept"]);
});

test("Claude: module linking follows import-map keys written as addresses and scopes with %20", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const files = new Map([
    ["src/app.js", "import { boot } from \"./config.js\";\nimport \"./vendor.js\";\nimport { a } from \"../lib/a.js\";\nboot(a);"],
    ["src/config.js", "export const dev = 1;"],
    ["prod.js", "export const boot = () => {};"],
    ["lib-v2/a.js", "export const a = 2;"],
    ["Sales Charts/app.js", "import { draw } from \"renderer\";\ndraw();"],
    ["plot.js", "export const draw = () => {};"],
  ]);
  const map = { imports: { "./src/config.js": "./prod.js", "./src/vendor.js": "https://cdn.example/vendor.js", "./lib/": "./lib-v2/" },
    scopes: { "./Sales%20Charts/": { renderer: "./plot.js" } } };
  const page = withModuleCode(inlinePageAssets(`<script type="importmap">${JSON.stringify(map)}</script>` +
    "<script type=\"module\" src=\"src/app.js\"></script><script type=\"module\" src=\"Sales%20Charts/app.js\"></script>", files, "index.html", { linkModules: true }));
  assert.ok(page.includes("import { boot } from \"cmx-file/prod.js\";"), page);
  assert.ok(page.includes("import \"https://cdn.example/vendor.js\";"), page);
  assert.ok(page.includes("import { a } from \"cmx-file/lib-v2/a.js\";"), page);
  assert.ok(page.includes("import { draw } from \"cmx-file/plot.js\";"), page);
  assert.doesNotMatch(page, /cmx-file\/src\/config\.js/);
});

test("Claude: a deferred script goes before the page's own </body>, not one in a comment or a script after it", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const files = new Map([["app.js", "document.body.dataset.ready = 'yes';"]]);
  const page = inlinePageAssets("<html><body><p>loading</p><script defer src=\"app.js\"></script></body></html><!-- Insert analytics before </body> -->", files);
  assert.ok(page.indexOf("ready = 'yes'") < page.indexOf("</body>"), page);
  assert.ok(page.endsWith("</html><!-- Insert analytics before </body> -->"), page);
  const quoted = inlinePageAssets("<body><script defer src=\"app.js\"></script></body><script>const end = \"</body>\";</script>", files);
  assert.ok(quoted.startsWith("<body><script>document.body.dataset.ready = 'yes';</script></body>"), quoted);
});

// ------------------------------ Codex last check 2026-12-03

test("Claude: a command after assignments is what may fail; a comment or blank line after && keeps it waiting", () => {
  const report = `${OUT}/report.md`;
  assert.deepEqual(shellCase(`LC_ALL=C grep -q DRAFT ${report} && cp /tmp/revised.md ${report} || true`), [null, "kept"]);
  assert.deepEqual(shellCase(`CI=true grep -q DRAFT ${report} && cp /tmp/revised.md ${report} || true`), [null, "kept"], "true is the value, not the command");
  assert.deepEqual(shellCase(`DONE=yes\nCI=true && cp /tmp/revised.md ${report}`), ["v2", "kept"]);
  assert.deepEqual(shellCase(`RESULT="$(./validate.sh)" && cp /tmp/revised.md ${report}`), [null, "kept"], "a command substitution may fail");
  assert.deepEqual(shellCase(`echo '$(not run)' && cp /tmp/revised.md ${report}`), ["v2", "kept"]);
  assert.deepEqual(shellCase(`RESULT="'$(false)'" && cp /tmp/revised.md ${report} || true`), [null, "kept"], "single quotes in double quotes are text");
  assert.deepEqual(shellCase(`NAME="Sales Summary" LANG=C && cp /tmp/revised.md ${report}`), ["v2", "kept"], "assignments alone do not fail");
  assert.deepEqual(shellCase(`export LC_ALL=C && cp /tmp/revised.md ${report}`), ["v2", "kept"]);
  assert.deepEqual(shellCase(`grep -q DRAFT ${report} &&\n  # Publish after validation\n  cp /tmp/revised.md ${report} || true`), [null, "kept"]);
  assert.deepEqual(shellCase(`grep -q DRAFT ${report} &&\n\n  cp /tmp/revised.md ${report}`), [null, "kept"]);
});

test("Claude: a recursive copy of a folder named like a file; a name joined from quoted and plain parts", () => {
  const files = [["/tmp/site.v2/index.html", "new"], [`${OUT}/site.v2/index.html`, "old"]];
  assert.deepEqual(shellCase(`cp -R /tmp/site.v2 ${OUT}/`, { files }), [null, "kept", "new", null]);
  assert.deepEqual(shellCase(`cp -r /tmp/revised.md ${OUT}/report.md`, { files }), ["v2", "kept", "new", "old"], "a known file copied with -r");
  const sales = [[`${OUT}/Sales Summary.md`, "old"]];
  assert.deepEqual(shellCase(`cd /tmp && cp revised.md ${OUT}/"Sales Summary.md"`, { files: sales }), ["v1", "kept", "v2"]);
  assert.deepEqual(shellCase(`cd /tmp && printf updated | tee ${OUT}/"Sales Summary.md"`, { files: sales }), ["v1", "kept", null]);
  assert.deepEqual(shellCase(`printf updated > ${OUT}/'Sales Summary.md'`, { files: sales }), ["v1", "kept", null]);
  assert.deepEqual(shellCase(`cd /tmp && cp -v revised.md x.md > ${OUT}/"Sales Summary.md"`, { files: sales }), ["v1", "kept", null]);
});

test("Claude: an import-map key with a query matches only that query; a lowercased page does not move the end tag", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const files = new Map([
    ["app.js", "import { boot } from \"./config.js\";\nimport { preview } from \"./config.js?preview\";\nboot(preview);"],
    ["config.js", "export function boot() {}"],
    ["demo.js", "export const preview = true;"],
  ]);
  const page = withModuleCode(inlinePageAssets("<p>Loading</p><script type=\"importmap\">{\"imports\":{\"./config.js?preview\":\"./demo.js\"}}</script>" +
    "<script type=\"module\" src=\"app.js\"></script>", files, "index.html", { linkModules: true }));
  assert.ok(page.includes("import { boot } from \"cmx-file/config.js\";"), page);
  assert.ok(page.includes("import { preview } from \"cmx-file/demo.js\";"), page);
  // One address spelled two ways (%20 and a space) is one key.
  const spelled = inlinePageAssets("<script type=\"importmap\">{\"imports\":{\"./config.js?view=Sales%20Summary\":\"./demo.js\"}}</script>" +
    "<script type=\"module\">import { preview } from \"./config.js?view=Sales Summary\"; globalThis.preview = preview;</script>", files, "index.html", { linkModules: true });
  assert.ok(spelled.includes("import { preview } from \"cmx-file/demo.js\";"), spelled);
  const turkish = inlinePageAssets("<html><head><title>İstanbul</title><script defer src=\"app.js\"></script></head><body><p>İstanbul</p></body></html><!-- Insert analytics before </body> -->",
    new Map([["app.js", "document.body.dataset.ready = \"yes\";"]]));
  assert.ok(turkish.includes("<p>İstanbul</p><script>document.body.dataset.ready = \"yes\";</script></body></html><!--"), turkish);
});

// ------------------------------ Codex release gate 2026-12-03

test("Claude: a scope applies to a module by the address it was loaded under; of two keys that are one, the later counts", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const link = (page, files) => inlinePageAssets(page, new Map(files), "index.html", { linkModules: true });
  const plot = ["plot.js", "export function draw() { document.title = \"ready\"; }"];
  const queried = withModuleCode(link("<script type=\"importmap\">{\"scopes\":{\"./app.js?v=2\":{\"renderer\":\"./plot.js\"},\"./lib.js?v=3\":{\"renderer\":\"./plot.js\"}}}</script>" +
    "<script type=\"module\" src=\"./app.js?v=2\"></script>",
  [["app.js", "import { draw } from \"renderer\";\nimport \"./lib.js?v=3\";\ndraw();"], ["lib.js", "import { draw } from \"renderer\";"], plot]));
  assert.ok(queried.includes("import { draw } from \"cmx-file/plot.js\";\nimport \"cmx-file/lib.js?v=3\";"), queried);
  const lib = /"cmx-file\/lib\.js\?v=3":"data:text\/javascript;base64,([^"]+)"/.exec(queried);
  assert.equal(Buffer.from(lib[1], "base64").toString("utf8"), "import { draw } from \"cmx-file/plot.js\";");
  const brackets = withModuleCode(link("<script type=\"importmap\">{\"scopes\":{\"./charts/[sales]/\":{\"renderer\":\"./plot.js\"}}}</script>" +
    "<script type=\"module\" src=\"./charts/[sales]/app.js\"></script>", [["charts/[sales]/app.js", "import { draw } from \"renderer\";"], plot]));
  assert.ok(brackets.includes("import { draw } from \"cmx-file/plot.js\";"), brackets);
  const twice = link("<script type=\"importmap\">{\"imports\":{\"./config.js?view=Sales%20Summary\":\"./empty.js\",\"./config.js?view=Sales Summary\":\"./plot.js\"}}</script>" +
    "<script type=\"module\">import { draw } from \"./config.js?view=Sales Summary\"; draw();</script>", [["empty.js", "export {};"], plot]);
  assert.ok(twice.includes("import { draw } from \"cmx-file/plot.js\";"), twice);
});

test("Claude: a file imported under two addresses is two modules; of two scope keys that are one address, the later counts", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const link = (page, files) => inlinePageAssets(page, new Map(files), "index.html", { linkModules: true });
  const decoded = (page, name) => {
    const found = new RegExp(`"${name.replace(/[.?]/g, "\\$&")}":"data:text/javascript;base64,([^"]+)"`).exec(page);
    return found ? Buffer.from(found[1], "base64").toString("utf8") : null;
  };
  const adapter = link("<script type=\"importmap\">{\"imports\":{\"renderer\":\"./full.js\"},\"scopes\":{\"./adapter.js?compact\":{\"renderer\":\"./compact.js\"}}}</script>" +
    "<script type=\"module\">import { label } from \"./adapter.js?compact\"; import { draw } from \"./adapter.js\"; draw(label);</script>",
  [["adapter.js", "export * from \"renderer\";"], ["compact.js", "export const label = \"ready\";"], ["full.js", "export const label = \"ready\"; export function draw(label) { document.title = label; }"]]);
  assert.ok(adapter.includes("import { label } from \"cmx-file/adapter.js?compact\"; import { draw } from \"cmx-file/adapter.js\";"), adapter);
  assert.equal(decoded(adapter, "cmx-file/adapter.js?compact"), "export * from \"cmx-file/compact.js\";");
  assert.equal(decoded(adapter, "cmx-file/adapter.js"), "export * from \"cmx-file/full.js\";");
  const scopes = withModuleCode(link("<script type=\"importmap\">{\"scopes\":{\"./Sales%20Charts/\":{\"renderer\":\"./old.js\",\"extra\":\"./old.js\"},\"./Sales Charts/\":{\"renderer\":\"./plot.js\"}}}</script>" +
    "<script type=\"module\" src=\"Sales Charts/app.js\"></script>",
  [["Sales Charts/app.js", "import \"renderer\";\nimport \"extra\";"], ["plot.js", ""], ["old.js", ""]]));
  assert.ok(scopes.includes("import \"cmx-file/plot.js\";\nimport \"extra\";"), scopes);
});

// ------------------------------ Codex and Gemini final realistic pass 2026-12-03

test("Claude: code given on several lines in quotes, a folder removed or moved, and a name with an escaped space", () => {
  const report = `${OUT}/report.md`;
  assert.deepEqual(shellCase(`python3 -c '\nwith open("${report}", "w") as f:\n    f.write("v2")\n'`), [null, "kept"]);
  assert.deepEqual(shellCase(`python3 -c "\nimport pathlib\npathlib.Path('${report}').write_text('v2')\n"`), [null, "kept"]);
  assert.deepEqual(shellCase(`node -e '\nconst fs = require("fs");\nfs.writeFileSync("${report}", "v2");\n'`), [null, "kept"]);
  assert.deepEqual(shellCase(`sed -i '\ns/v1/v2/\n' ${report}`), [null, "kept"]);
  // The quoted lines are the command's: a copy after them is still followed.
  assert.deepEqual(shellCase(`python3 -c '\nprint("checked")\n'\ncp /tmp/revised.md ${report}`), ["v2", "kept"]);
  assert.deepEqual(shellCase(`echo "it's done"\ncp /tmp/revised.md ${report}`), ["v2", "kept"], "an apostrophe in double quotes opens nothing");
  assert.deepEqual(shellCase(`cp /tmp/revised.md /tmp/copy.md # don't forget\ncp /tmp/revised.md ${report}`), ["v2", "kept"], "nor one in a comment");
  assert.deepEqual(shellCase(`echo It\\'s done\ncp /tmp/revised.md ${report}`), ["v2", "kept"], "nor an escaped one");
  // "<<" in quotes is not a here-document; "<<\\EOF" is one.
  assert.deepEqual(shellCase(`python3 -c "n = 4; print(1 << n)"\ncp /tmp/revised.md ${report}`), ["v2", "kept"]);
  assert.deepEqual(shellCase(`python3 - <<\\EOF\ncp /tmp/revised.md ${report}\nEOF`), [null, "kept"], "the lines are the script's text, not a copy");

  const site = [[`${OUT}/site/index.html`, "old-site"], ["/tmp/site/index.html", "new-site"]];
  assert.deepEqual(shellCase(`rm -rf ${OUT}/site && mv /tmp/site ${OUT}/site`, { files: site }), ["v1", "kept", null, null]);
  assert.deepEqual(shellCase(`rm -rf ${OUT}/site\nmv /tmp/site ${OUT}/site`, { files: site }), ["v1", "kept", null, null]);
  assert.deepEqual(shellCase(`mv /tmp/site ${OUT}/`, { files: site }), [null, "kept", null, null], "a folder moved into the folder");
  assert.deepEqual(shellCase(`rm -rf ${OUT}/site`, { files: site }), ["v1", "kept", null, "new-site"]);
  assert.deepEqual(shellCase(`rm -rf ${OUT}/site/`, { files: site }), ["v1", "kept", null, "new-site"]);
  const dotted = [[`${OUT}/site.v2/index.html`, "old-site"], ["/tmp/site.v2/index.html", "new-site"]];
  assert.deepEqual(shellCase(`mv /tmp/site.v2 ${OUT}/`, { files: dotted }), [null, "kept", null, null], "a folder named like a file");
  assert.deepEqual(shellCase("mv /tmp/build /tmp/site", { files: site }), ["v1", "kept", "old-site", null], "a name without an extension may be a folder");
  assert.deepEqual(shellCase(`mv /tmp/revised.md ${OUT}/notes.md`, { files: site }), ["v1", "kept", "old-site", "new-site"], "a file moved");
  assert.deepEqual(shellCase(`python3 -c 'print(4 / 2)'\nls ${OUT}/site`, { files: site }), ["v1", "kept", "old-site", "new-site"]);
  assert.deepEqual(shellCase("python3 /tmp/count.py /", { files: site }), [null, null, null, null], "a script given the root folder");

  const sales = [[`${OUT}/Sales Summary.md`, "old-sales"]];
  assert.deepEqual(shellCase(`sed -i 's/old/new/' ${OUT}/Sales\\ Summary.md`, { files: sales }), ["v1", "kept", null]);
  assert.deepEqual(shellCase(`cd ${OUT} && sed -i 's/old/new/' Sales\\ Summary.md`, { files: sales }), ["v1", "kept", null]);
  assert.deepEqual(shellCase(`rm ${OUT}/Sales\\ Summary.md`, { files: sales }), ["v1", "kept", null]);

  // sed's long option, or -i after the script; cp after an assignment.
  assert.deepEqual(shellCase(`sed --in-place 's/v1/v2/' ${report}`), [null, "kept"]);
  assert.deepEqual(shellCase(`sed -e 's/v1/v2/' -i ${report}`), [null, "kept"]);
  assert.deepEqual(shellCase(`sed -n '1,5p' ${report} | grep -i draft`), ["v1", "kept"], "printing lines writes nothing");
  assert.deepEqual(shellCase(`LC_ALL=C cp /tmp/build/*.md ${OUT}/`), [null, "kept"]);
  assert.deepEqual(shellCase(`LC_ALL=C cp /tmp/revised.md ${report}`), ["v2", "kept"]);
});

// ------------------------------ Codex re-check and live check 2026-12-03

test("Claude: a file only read in code stays known; a script written by a here-document, or named relative to a folder that is not known, is read", () => {
  const report = `${OUT}/report.md`;
  // As in a live chat: a check that reads the page and writes a scratch copy.
  const page = [["/home/claude/todo.html", "<script>run()</script>"]];
  assert.deepEqual(shellCase("cd /home/claude && python3 -c \"\nimport re;s=open('todo.html').read()\nopen('/tmp/check.js','w').write(re.findall(r'<script>(.*?)</script>',s,re.S)[0])\" && node --check /tmp/check.js && echo OK", { files: page }),
    ["v1", "kept", page[0][1]]);
  assert.deepEqual(shellCase(`python3 -c "import json; json.load(open('${report}', encoding='utf-8'))"`), ["v1", "kept"]);
  assert.deepEqual(shellCase(`python3 -c "from pathlib import Path; print(len(Path('${report}').read_text()))"`), ["v1", "kept"]);
  assert.deepEqual(shellCase(`python3 -c "import os; print(os.listdir('${OUT}'))"`), [null, "kept"], "a listing: the code may write what it lists");
  assert.deepEqual(shellCase(`node -e "console.log(require('fs').readFileSync('${report}', 'utf8').length)"`), ["v1", "kept"]);
  assert.deepEqual(shellCase(`python3 -c "open('${report}', 'w').write('v2')"`), [null, "kept"]);
  assert.deepEqual(shellCase(`python3 -c "open('${report}', 'r+').write('v2')"`), [null, "kept"]);
  assert.deepEqual(shellCase(`python3 -c "s = open('${report}').read(); open('${report}', 'w').write(s)"`), [null, "kept"], "read, then written");

  assert.deepEqual(shellCase(`cat > /tmp/finalize.py <<'PY'\nfrom pathlib import Path\nPath('${report}').write_text('FINAL')\nPY\npython3 /tmp/finalize.py`), [null, "kept"]);
  const finalize = ["/home/claude/finalize.py", `open("${report}", "w").write("FINAL")\n`];
  assert.deepEqual(shellCase("python3 finalize.py", { files: [finalize] }), [null, "kept", finalize[1]]);
  assert.deepEqual(shellCase("python3 other.py", { files: [finalize] }), ["v1", "kept", finalize[1]], "another script's name");

  // A here-document's text is the file's, as written.
  const notes = [[`${OUT}/notes.md`, "old"]];
  assert.deepEqual(shellCase(`cat > ${OUT}/notes.md <<'EOF'\n# Notes\nCosts $5\nEOF`, { files: notes }), ["v1", "kept", "# Notes\nCosts $5\n"]);
  assert.deepEqual(shellCase(`cat <<EOF > ${OUT}/notes.md\n# Notes\nEOF`, { files: notes }), ["v1", "kept", "# Notes\n"]);
  assert.deepEqual(shellCase(`cat > ${OUT}/notes.md <<-EOF\n\t# Notes\n\tEOF`, { files: notes }), ["v1", "kept", "# Notes\n"]);
  assert.deepEqual(shellCase(`cat > ${OUT}/notes.md <<EOF\nBuilt on $(date)\nEOF`, { files: notes }), ["v1", "kept", null], "the shell changes it");
  assert.deepEqual(shellCase(`cat >> ${OUT}/notes.md <<'EOF'\nmore\nEOF`, { files: notes }), ["v1", "kept", null], "appended");
  assert.deepEqual(shellCase(`grep -q x /tmp/a || cat > ${OUT}/notes.md <<'EOF'\nnew\nEOF`, { files: notes }), ["v1", "kept", null], "may not run");
});

test("Claude: a folder named in code, or a path built in it, may have any of its files written", () => {
  const files = [["/tmp/build/report.md", "FINAL"]];
  assert.deepEqual(shellCase("python3 - <<'PY'\nfrom shutil import copytree\ncopytree('/tmp/build', '/mnt/user-data/outputs', dirs_exist_ok=True)\nPY", { files }), [null, "kept", null]);
  assert.deepEqual(shellCase("python3 - <<'PY'\nfor name in ['a', 'b']:\n    open(f\"/mnt/user-data/outputs/{name}.md\", \"w\").write(name)\nPY"), [null, "kept"]);
  assert.deepEqual(shellCase("python3 - <<'PY'\nprint('a/b'.split('/'), f'/{1}')\nPY"), ["v1", "kept"], "not the root folder");
  assert.deepEqual(shellCase("python3 - <<'PY'\nimport os\nprint(sorted(os.listdir('/mnt/user-data/outputs')))\nPY"), [null, "kept"], "a folder listed: its files may be written");
  assert.deepEqual(shellCase("ls -la /mnt/user-data/outputs"), ["v1", "kept"], "ls only lists");
});

test("Claude: to run, a data file is found by its place, also from a module's address or by its folder, within a budget", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const shimOf = (page) => {
    const found = /<script>(\(\(\) => \{ const files = [\s\S]*?)<\/script>/.exec(page);
    if (!found) return null;
    const calls = [];
    function FakeRequest(input) { this.url = input; }
    const context = { URL, Proxy, Reflect, window: { fetch: (input) => { calls.push(input); return input; }, Request: FakeRequest } };
    vm.runInNewContext(found[1], context);
    return context.window;
  };
  const big = "date,total\n" + "2026-12-01,42.00\n".repeat(80000);
  // A page that fetches from the web: a local file of the same name is not put in.
  const web = inlinePageAssets("<script>fetch(\"https://data.example.org/sales.csv\")</script>", new Map([["sales.csv", "date,total\n2026-12-01,42.00\n"]]), "index.html", { linkModules: true });
  assert.equal(shimOf(web), null, web.slice(0, 300));
  // By its place as an address.
  const spelled = inlinePageAssets("<script>fetch(\"./Sales%20Summary.json\")</script>", new Map([["Sales Summary.json", "{}"]]), "index.html", { linkModules: true });
  assert.match(shimOf(spelled).fetch("./Sales%20Summary.json"), /^data:application\/json;base64,/);
  // By its folder: fetch("data/" + year + ".json").
  const year = inlinePageAssets("<script>const year = 2025; fetch(\"data/\" + year + \".json\");</script>", new Map([["data/2025.json", "{\"total\":7}"]]), "index.html", { linkModules: true });
  assert.match(shimOf(year).fetch("data/2025.json"), /^data:application\/json;base64,/);
  // From a module: new URL("../data/sales.json", import.meta.url), and new Request(...).
  const files = new Map([["js/app.js", "const url = new URL(\"../data/sales.json\", import.meta.url); fetch(url); fetch(new Request(\"./data/sales.json\"));"], ["data/sales.json", "{\"total\":7}"]]);
  const module = inlinePageAssets("<script type=\"module\" src=\"js/app.js\"></script>", files, "index.html", { linkModules: true });
  const map = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(module)[1]).imports;
  const app = Buffer.from(map["cmx-file/js/app.js"].replace(/^data:text\/javascript;base64,/, ""), "base64").toString("utf8");
  assert.ok(app.startsWith("const url = new URL(\"../data/sales.json\", \"https://cmx.invalid/js/app.js\");"), app);
  const window = shimOf(module);
  assert.match(window.fetch(new URL("../data/sales.json", "https://cmx.invalid/js/app.js")), /^data:application\/json;base64,/);
  const request = new window.Request("./data/sales.json", { method: "GET" });
  assert.match(request.url, /^data:application\/json;base64,/);
  assert.ok(request instanceof window.Request);
  assert.equal(new window.Request("https://api.example/x").url, "https://api.example/x");
  // Over the budget: the larger file is left out, the page still runs.
  const over = inlinePageAssets("<script>fetch(\"data/big.csv\"); fetch(\"data/small.json\");</script>",
    new Map([["data/big.csv", big.repeat(2)], ["data/small.json", "{}"]]), "index.html", { linkModules: true });
  assert.equal(shimOf(over).fetch("data/big.csv"), "data/big.csv");
  assert.match(shimOf(over).fetch("data/small.json"), /^data:application\/json;base64,/);
  assert.ok(over.length < 100000, String(over.length));
});

test("Replay: a library already in the page as a data: address is not one to load from the web", () => {
  const doc = "<link rel=\"stylesheet\" href=\"data:text/css;base64,Ym9keXt9\"><script defer src=\"data:text/javascript;base64,MQ==\"></script>" +
    "<script src=\"https://cdn.example/lib.js\"></script>";
  assert.deepEqual(replay.libraryTags(doc).map((tag) => tag.url), ["https://cdn.example/lib.js"]);
});

test("Claude: a published file named with ./ is the page's file", () => {
  const files = [
    { as: "./index.html", content: "<link rel=\"stylesheet\" href=\"css/site.css\"><p>Hi</p>" },
    { as: "./css/site.css", content: "p { color: teal; }" },
  ];
  const data = claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "mcp__Artifacts__publish_files", { slug: "page-3", title: "Site", files }),
    result("t1", JSON.stringify({ slug: "page-3" })),
  ])]);
  const [version] = siteContent.claudeVersions(data);
  assert.ok(version.text.includes("<style>p { color: teal; }</style>"), version.text);
});

// A replay page with the code of its linked modules (from its import map)
// after it.
function withModuleCode(page) {
  const found = /<script type="importmap">([\s\S]*?)<\/script>/.exec(page);
  if (!found) return page;
  const codes = Object.values(JSON.parse(found[1]).imports || {})
    .map((address) => /^data:[^;,]+;base64,(.*)$/.exec(String(address)))
    .filter(Boolean).map((parts) => Buffer.from(parts[1], "base64").toString("utf8"));
  return [page, ...codes].join("\n");
}

test("Claude: to run, a module loaded by src and imported is one module; deferred scripts and stylesheet links keep their place; data files are fetched from the artifact", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const files = new Map([
    ["app.js", "import { state } from \"./state.js\"; state.count += 1;"],
    ["state.js", "export const state = { count: 0 };"],
    ["chart-setup.js", "Chart.defaults.color = \"#333\";"],
    ["dark.css", "body { background: #000; }"],
    ["data/Sales Summary.json", "{\"total\": 3}"],
    ["notes.txt", "not named by the page"],
    ["main.js", "fetch(\"./data/Sales%20Summary.json\").then((r) => r.json());\nimport(\"./state.js\");"],
  ]);
  const html = "<html><head><link rel=\"stylesheet\" href=\"dark.css\" id=\"dark\" disabled>" +
    "<script defer src=\"https://cdn.example/chart.js\"></script><script defer src=\"chart-setup.js\"></script></head>" +
    "<body><script type=\"module\" src=\"./app.js\"></script><script type=\"module\">import \"./app.js\";</script>" +
    "<script src=\"main.js\"></script></body></html>";
  const page = inlinePageAssets(html, files, "index.html", { linkModules: true });
  // app.js once, under one name, however it is loaded.
  assert.ok(page.includes("<script type=\"module\">import \"cmx-file/app.js\";</script><script type=\"module\">import \"cmx-file/app.js\";</script>"), page);
  const map = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(page)[1]).imports;
  assert.deepEqual(Object.keys(map).sort(), ["cmx-file/app.js", "cmx-file/state.js"]);
  // A classic script stays in place, its import() linked.
  assert.ok(page.includes("<script>fetch(\"./data/Sales%20Summary.json\").then((r) => r.json());\nimport(\"cmx-file/state.js\");</script>"), page);
  // A deferred script stays after the one from the web it needs.
  const cdn = page.indexOf("<script defer src=\"https://cdn.example/chart.js\"></script>");
  const setup = /<script defer src="data:text\/javascript;base64,([^"]+)"><\/script>/.exec(page);
  assert.ok(cdn >= 0 && setup && cdn < setup.index && setup.index < page.indexOf("</head>"), page);
  assert.equal(Buffer.from(setup[1], "base64").toString("utf8"), "Chart.defaults.color = \"#333\";");
  // The stylesheet link stays, with its id and disabled, for the page to switch.
  const link = /<link rel="stylesheet" href="data:text\/css;base64,([^"]+)" id="dark" disabled>/.exec(page);
  assert.ok(link, page);
  assert.equal(Buffer.from(link[1], "base64").toString("utf8"), "body { background: #000; }");
  // A fetch of a data file the page names is answered from the artifact,
  // before any of the page's scripts runs; other fetches go out as asked.
  const shim = /<script>(\(\(\) => \{ const files = [\s\S]*?)<\/script>/.exec(page);
  assert.ok(shim && shim.index < page.indexOf("<script type=\"importmap\">"), page);
  const calls = [];
  const context = { URL, window: { fetch: (input) => { calls.push(input); return input; } } };
  vm.runInNewContext(shim[1], context);
  const fetched = (input) => context.window.fetch(input);
  assert.equal(Buffer.from(fetched("./data/Sales%20Summary.json").replace(/^data:application\/json;base64,/, ""), "base64").toString("utf8"), "{\"total\": 3}");
  assert.match(fetched("data/Sales Summary.json?v=2"), /^data:application\/json;base64,/);
  assert.equal(fetched("https://api.example/data/Sales%20Summary.json"), "https://api.example/data/Sales%20Summary.json");
  assert.equal(fetched("//cdn.example/data/Sales%20Summary.json"), "//cdn.example/data/Sales%20Summary.json");
  assert.equal(fetched("./notes.txt"), "./notes.txt", "a file the page does not name is not put in");
  assert.equal(fetched("./missing.json"), "./missing.json");
  // The text (Markdown) is unchanged: a style element, the deferred script
  // at the end, no fetch.
  const text = inlinePageAssets(html, files, "index.html");
  assert.ok(text.includes("<style>body { background: #000; }</style>"), text);
  assert.doesNotMatch(text, /const files =|cmx-file|data:text/);
});

test("Claude: a script the reply wrote and runs may write the files it names; a pattern or a variable any file", () => {
  const report = `${OUT}/report.md`;
  const finalize = ["/tmp/finalize.py", "from pathlib import Path\nPath(\"/mnt/user-data/outputs/report.md\").write_text(\"FINAL\")\n"];
  const reader = ["/tmp/count.py", "print(len(open('/tmp/other.txt').read()))\n"];
  assert.deepEqual(shellCase("python3 /tmp/finalize.py", { files: [finalize] }), [null, "kept", finalize[1]]);
  const publish = ["/tmp/publish.sh", "#!/bin/bash\ncp /tmp/revised.md /mnt/user-data/outputs/report.md\n"];
  assert.deepEqual(shellCase("cd /tmp && bash -e publish.sh", { files: [publish] }), [null, "kept", publish[1]], "its copy may not run as written");
  assert.deepEqual(shellCase("cd /tmp && ./publish.sh", { files: [publish] }), [null, "kept", publish[1]]);
  assert.deepEqual(shellCase("bash -c 'echo hi'", { files: [publish] }), ["v1", "kept", publish[1]], "code given in the command");
  assert.deepEqual(shellCase("bash -c /tmp/publish.sh", { files: [publish] }), [null, "kept", publish[1]], "a script given to bash -c runs");
  assert.deepEqual(shellCase(`bash <<'EOF'\necho final > ${OUT}/report.md\nEOF`), [null, "kept"], "a redirection in a here-document");
  assert.deepEqual(shellCase("python3 /tmp/count.py", { files: [reader] }), ["v1", "kept", reader[1]], "a script that names no known file");
  assert.deepEqual(shellCase("python3 -c 'print(1)'"), ["v1", "kept"]);
  assert.deepEqual(shellCase("sed -i 's/$DATE/2026-12-03/' /tmp/revised.md"), ["v1", "kept"], "a $ in single quotes is text");
  assert.deepEqual(shellCase("python3 \"/tmp/finalize.py\"", { files: [finalize] }), [null, "kept", finalize[1]], "a quoted script name");
  assert.deepEqual(shellCase(`cd ${OUT} && sed -i 's/DRAFT/FINAL/g' *.md`), [null, "kept"]);
  assert.deepEqual(shellCase(`cd ${OUT} && sed -i 's/DRAFT/FINAL/g' *.csv`), ["v1", "kept"], "a pattern that matches no known file");
  assert.deepEqual(shellCase("sed -i 's/DRAFT/FINAL/g' /tmp/*.md"), ["v1", "kept"], "a pattern for another folder");
  assert.deepEqual(shellCase("sed -i 's/DRAFT/FINAL/g' *.md"), [null, null], "a pattern in a folder that is not known");
  assert.deepEqual(shellCase(`for f in ${OUT}/*.txt; do sed -i 's/a/b/' "$f"; done`), [null, null], "a variable may name any file");
  assert.deepEqual(shellCase(`echo "copied > $OUT" && cat ${report} > /tmp/copy.md`), ["v1", "kept"], "reading a file into another does not change it");
});

// ------------------------------------ Codex second re-check 2026-12-03

test("Claude: a helper written and run by a relative name, or run twice, writes the files it names", () => {
  const report = `${OUT}/report.md`;
  const helper = `from pathlib import Path\nPath('${report}').write_text('FINAL')\n`;
  assert.deepEqual(shellCase(`cat > finalize.py <<'PY'\n${helper}PY\npython3 finalize.py`), [null, "kept"]);
  assert.deepEqual(shellCase(`cat > ./finalize.py <<'PY'\n${helper}PY\npython3 ./finalize.py`), [null, "kept"]);
  assert.deepEqual(shellCase(`cat > finalize.py <<'PY'\nprint(1)\nPY\npython3 finalize.py`), ["v1", "kept"], "a helper that names no known file");
  assert.deepEqual(shellCase(`cat > finalize.py <<'PY'\n${helper}PY\necho 'print(1)' > finalize.py\npython3 finalize.py`), ["v1", "kept"], "replaced by a redirection: not the helper written");
  // The same script run twice: the first run leaves it known.
  const finalize = ["/tmp/finalize.py", helper];
  assert.deepEqual(shellCase(`python3 /tmp/finalize.py\ncat > ${report} <<'MD'\nREVISED DRAFT\nMD\npython3 /tmp/finalize.py`, { files: [finalize] }), [null, "kept", helper]);
  assert.deepEqual(shellCase(`python3 /tmp/finalize.py\ncat > ${report} <<'MD'\nREVISED DRAFT\nMD`, { files: [finalize] }), ["REVISED DRAFT\n", "kept", helper]);
});

test("Claude: a folder named relative to the folder of a cd in code, or listed, may have its files written", () => {
  const build = [["/tmp/build/report.md", "FINAL"]];
  assert.deepEqual(shellCase("cd /mnt/user-data && python3 - <<'PY'\nimport shutil\nshutil.copytree('/tmp/build', 'outputs', dirs_exist_ok=True)\nPY", { files: build }), [null, "kept", null]);
  assert.deepEqual(shellCase("cd /mnt/user-data && python3 - <<'PY'\nfor name in ['a']:\n    open(f'outputs/{name}.md', 'w').write(name)\nPY"), [null, "kept"]);
  assert.deepEqual(shellCase("cd /mnt/user-data && python3 -c \"print('.'.join(['a', 'b']))\""), ["v1", "kept"], "'.' alone is not a folder");
  assert.deepEqual(shellCase("python3 - <<'PY'\nimport shutil\nshutil.copytree('/tmp/build', 'outputs', dirs_exist_ok=True)\nPY", { files: build }), ["v1", "kept", null], "no cd: 'outputs' is not known (only /tmp/build is named)");
  const listing = "node - <<'JS'\nconst fs = require('node:fs');\nconst path = require('node:path');\n" +
    "for (const e of fs.readdirSync('/mnt/user-data/outputs', {withFileTypes: true})) {\n  if (!e.name.endsWith('.md')) continue;\n" +
    "  const file = path.join(e.parentPath, e.name);\n  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('DRAFT', 'FINAL'));\n}\nJS";
  assert.deepEqual(shellCase(listing), [null, "kept"]);
});

test("Claude: a here-document ends at its delimiter exactly; an indented one is its text", () => {
  const notes = [[`${OUT}/notes.md`, "old"]];
  const guide = "## Bootstrap\n\n    cat > settings.ini <<EOF\n    color=blue\n    EOF\n\n## Usage\nRun the app.\n";
  assert.deepEqual(shellCase(`cat > ${OUT}/notes.md <<'EOF'\n${guide}EOF`, { files: notes }), ["v1", "kept", guide]);
  assert.deepEqual(shellCase(`cat > ${OUT}/notes.md <<-'EOF'\n\tline\n  EOF\n\tEOF`, { files: notes }), ["v1", "kept", "line\n  EOF\n"], "<<- strips tabs only");
  assert.deepEqual(shellCase(`cat > ${OUT}/notes.md <<-EOF\n\t# Notes\n\tEOF\ncp /tmp/revised.md ${OUT}/report.md`, { files: notes }), ["v2", "kept", "# Notes\n"], "the command after a <<- here-document");
  assert.deepEqual(shellCase(`cat > ${OUT}/notes.md <<'EOF'\nline\nEOF \nmore\nEOF`, { files: notes }), ["v1", "kept", "line\nEOF \nmore\n"], "a delimiter with a space after it is text");
  // Without its delimiter it runs to the end: not followed.
  assert.deepEqual(shellCase(`cat > ${OUT}/notes.md <<'EOF'\nline\n  EOF`, { files: notes }), ["v1", "kept", null]);
  const { shellSegments } = siteContent.__internals;
  assert.deepEqual(shellSegments(`cat > a.md <<'EOF'\n  EOF\nEOF\ncp a.md ${OUT}/`).map((part) => part.text), [`cat > a.md <<'EOF'\n  EOF\nEOF`, `cp a.md ${OUT}/`]);
});

test("Replay: a module's data file found by its place relative to the module or to a page in a folder; import.meta.url in a string stays text", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const shimOf = (page) => {
    const found = /<script>(\(\(\) => \{ const files = [\s\S]*?)<\/script>/.exec(page);
    if (!found) return null;
    function FakeRequest(input) { this.url = input; }
    const context = { URL, Proxy, Reflect, window: { fetch: (input) => input, Request: FakeRequest } };
    vm.runInNewContext(found[1], context);
    return context.window;
  };
  const chart = "try {\n  const r = await fetch(new URL(\"./data/sales.json\", import.meta.url));\n  document.querySelector(\"output\").textContent = (await r.json()).total;\n" +
    "} catch {\n  document.querySelector(\"output\").textContent = \"Data unavailable\";\n}";
  const page = inlinePageAssets("<output>Loading</output><script type=\"module\" src=\"js/chart.js\"></script>",
    new Map([["js/chart.js", chart], ["js/data/sales.json", "{\"total\":7}"]]), "index.html", { linkModules: true });
  assert.match(withModuleCode(page), /new URL\("\.\/data\/sales\.json", "https:\/\/cmx\.invalid\/js\/chart\.js"\)/);
  assert.match(shimOf(page).fetch(new URL("./data/sales.json", "https://cmx.invalid/js/chart.js")), /^data:application\/json;base64,/, page.slice(0, 400));
  // A page in a folder that fetches ../data/sales.json.
  const nested = inlinePageAssets("<script>fetch(\"../data/sales.json\")</script>", new Map([["pages/index.html", ""], ["data/sales.json", "{}"], ["other/notes.json", "{}"]]), "pages/index.html", { linkModules: true });
  assert.match(shimOf(nested).fetch("../data/sales.json"), /^data:application\/json;base64,/);
  assert.doesNotMatch(nested, /notes\.json/, "a file the page does not name");
  // From pages/index.html, "data/sales.json" is pages/data/sales.json: not the file at data/.
  const elsewhere = inlinePageAssets("<script>fetch(\"data/sales.json\")</script>", new Map([["pages/index.html", ""], ["data/sales.json", "{}"]]), "pages/index.html", { linkModules: true });
  assert.equal(shimOf(elsewhere), null, elsewhere.slice(0, 300));
  // "../" alone names no folder.
  const parent = inlinePageAssets("<script type=\"module\" src=\"js/app.js\"></script>", new Map([["js/app.js", "import(\"../lib/x.js\");"], ["notes.txt", "not named"]]), "index.html", { linkModules: true });
  assert.equal(shimOf(parent), null);

  // A string or a comment that says import.meta.url is left as it is.
  const logged = inlinePageAssets("<output>Loading</output><script type=\"module\" src=\"js/chart.js\"></script>",
    new Map([["js/chart.js", "// import.meta.url is this file\nconsole.log(\"import.meta.url\", import.meta.url, 'import.meta.url');\ndocument.querySelector(\"output\").textContent = \"Ready\";"]]),
    "index.html", { linkModules: true });
  const code = withModuleCode(logged).split("\n").slice(1).join("\n");
  assert.ok(code.includes("console.log(\"import.meta.url\", \"https://cmx.invalid/js/chart.js\", 'import.meta.url');"), code);
  assert.ok(code.includes("// import.meta.url is this file"), code);
  assert.doesNotThrow(() => new Function(code));
});

// ------------------------------------- Codex third re-check 2026-12-03

test("Claude: a helper written in one command and run in a later one, or from its folder, is read", () => {
  const report = `${OUT}/report.md`;
  const helper = `from pathlib import Path\nPath('${report}').write_text('FINAL')\n`;
  const twoCommands = (first, second) => siteContent.claudeVersions(claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "v1" }), result("t1", "ok"),
    use("t2", "bash_tool", { command: first }), result("t2", ""),
    use("t3", "bash_tool", { command: second }), result("t3", ""),
    use("t4", "present_files", { filepaths: [report] }), result("t4", "ok"),
  ])])).map((entry) => entry.text);
  assert.deepEqual(twoCommands(`cat > finalize.py <<'PY'\n${helper}PY`, "python3 finalize.py"), [null]);
  assert.deepEqual(twoCommands("cat > finalize.py <<'PY'\nprint(1)\nPY", "python3 finalize.py"), ["v1"], "a helper that names no known file");
  assert.deepEqual(twoCommands(`cat > finalize.py <<'PY'\n${helper}PY`, "rm finalize.py; echo 'print(1)' > finalize.py && python3 finalize.py"), ["v1"], "replaced before it ran");
  // (Behind a command that may fail, the replacement may not have run: its
  // earlier text may.)
  assert.deepEqual(twoCommands(`cat > finalize.py <<'PY'\n${helper}PY`, "rm finalize.py && echo 'print(1)' > finalize.py && python3 finalize.py"), [null], "a replacement that may not have run");
  assert.deepEqual(twoCommands(`cat > finalize.py <<'PY'\n${helper}PY`, "echo 'print(1)' >> finalize.py && python3 finalize.py"), [null], "added to: its text is still there");
  assert.deepEqual(shellCase(`cat > build/finalize.py <<'PY'\n${helper}PY\ncd build && python3 finalize.py`), [null, "kept"], "run from its folder");
});

test("Claude: the folder of a cd that code lists, walks or matches by a pattern may have its files written", () => {
  const rewrite = `cd ${OUT} && python3 - <<'PY'\nimport os\nfrom pathlib import Path\nfor name in os.listdir('.'):\n    if name.endswith('.md'):\n` +
    "        p = Path(name)\n        p.write_text(p.read_text().replace('DRAFT', 'FINAL'))\nPY";
  assert.deepEqual(shellCase(rewrite), [null, "kept"]);
  assert.deepEqual(shellCase(`cd ${OUT} && python3 -c "import glob; [open(f, 'a').write('x') for f in glob.glob('*.md')]"`), [null, "kept"]);
  assert.deepEqual(shellCase(`python3 -c "import glob; [open(f, 'a').write('x') for f in glob.glob('${OUT}/*.md')]"`), [null, "kept"]);
  assert.deepEqual(shellCase(`cd ${OUT} && node -e "for (const f of require('fs').readdirSync(process.cwd())) console.log(f)"`), [null, "kept"]);
  assert.deepEqual(shellCase("cd /tmp && python3 -c \"import os; print(os.listdir('.'))\""), ["v1", "kept"], "another folder");
  assert.deepEqual(shellCase(`cd ${OUT} && python3 -c "print('**bold**', '*' * 3, 'a.b'.split('.'))"`), ["v1", "kept"], "stars and dots that are not a pattern");
});

test("Claude: a shell script a command runs is followed as its own commands", () => {
  const report = `${OUT}/report.md`;
  const build = [["/tmp/build/report.md", "FINAL"]];
  assert.deepEqual(shellCase(`cat > /tmp/publish.sh <<'SH'\ncp -r /tmp/build/. ${OUT}/\nSH\nbash /tmp/publish.sh`, { files: build }), [null, "kept", "FINAL"]);
  const env = ["/tmp/publish", `#!/usr/bin/env bash\ncp -r /tmp/build/. ${OUT}/\n`];
  assert.deepEqual(shellCase("/tmp/publish", { files: [env, ...build] }), [null, "kept", env[1], "FINAL"], "a shell script by its first line");
  assert.deepEqual(shellCase("python3 /tmp/publish", { files: [env, ...build] }), ["v1", "kept", env[1], "FINAL"], "run by python: only the names in it count");
  const loop = ["/tmp/loop.sh", `bash /tmp/loop.sh\ncp /tmp/revised.md ${report}\n`];
  assert.equal(shellCase("bash /tmp/loop.sh", { files: [loop] }).length, 3, "a script that runs itself ends");
});

test("Replay: a data folder named on its own is found; import.meta.url in a template's ${...} is replaced", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const shimOf = (page) => {
    const found = /<script>(\(\(\) => \{ const files = [\s\S]*?)<\/script>/.exec(page);
    if (!found) return null;
    function FakeRequest(input) { this.url = input; }
    const context = { URL, Proxy, Reflect, window: { fetch: (input) => input, Request: FakeRequest } };
    vm.runInNewContext(found[1], context);
    return context.window;
  };
  const page = "<output>Loading</output><script type=\"module\" src=\"js/chart.js\"></script>";
  const constant = inlinePageAssets(page, new Map([
    ["js/chart.js", "const DATA_DIR = './data';\nconst r = await fetch(DATA_DIR + '/sales.json');\ndocument.querySelector('output').textContent = (await r.json()).total;"],
    ["data/sales.json", "{\"total\":7}"],
  ]), "index.html", { linkModules: true });
  assert.match(shimOf(constant).fetch("./data/sales.json"), /^data:application\/json;base64,/);

  const chart = "document.querySelector('main').innerHTML =\n  `<button data-url=\"${new URL('./data/sales.json', import.meta.url)}\">Load sales</button>`;\n" +
    "const label = `import.meta.url is ${import.meta.url}, nested ${`${import.meta.url}`}, object ${ {a: 1}.a + import.meta.url }`;\n" +
    "const tick = `it\\`s \"${import.meta.url}\"`;";
  const linked = inlinePageAssets(`<main></main>${page}`, new Map([["js/chart.js", chart], ["js/data/sales.json", "{\"total\":7}"]]), "index.html", { linkModules: true });
  const code = withModuleCode(linked).split("\n").slice(1).join("\n");
  const self = "\"https://cmx.invalid/js/chart.js\"";
  assert.ok(code.includes(`data-url="\${new URL('./data/sales.json', ${self})}"`), code);
  assert.ok(code.includes(`\`import.meta.url is \${${self}}, nested \${\`\${${self}}\`}, object \${ {a: 1}.a + ${self} }\``), code);
  assert.ok(code.includes(`const tick = \`it\\\`s "\${${self}}"\`;`), code);
  assert.doesNotThrow(() => new Function(code));
});

// ------------------------------------ Codex fourth re-check 2026-12-03

test("Claude: a shell script's commands only make files unknown, in the folder of the command that ran it", () => {
  const report = `${OUT}/report.md`;
  const helper = (text) => [["/tmp/publish.sh", text]];
  const copy = `cp /tmp/revised.md ${report}\n`;
  // Whether a helper's copy ran is not known: bash -n, an exit before it, a function never called.
  assert.deepEqual(shellCase("bash -n /tmp/publish.sh", { files: helper(copy) }), [null, "kept", copy]);
  const dry = `if [ "$1" = "--dry-run" ]; then\n  exit 0\nfi\n${copy}`;
  assert.deepEqual(shellCase("bash /tmp/publish.sh --dry-run", { files: helper(dry) }), [null, "kept", dry]);
  const later = `publish() {\n  ${copy}}\necho Ready\n`;
  assert.deepEqual(shellCase("bash /tmp/publish.sh", { files: helper(later) }), [null, "kept", later]);
  const reads = `grep -c DRAFT ${report}\nwc -l ${report}\n`;
  assert.deepEqual(shellCase("bash /tmp/publish.sh", { files: helper(reads) }), ["v1", "kept", reads], "a helper that only reads it");
  // The helper starts in the folder of the command.
  const rewrite = "python3 - <<'PY'\nfrom pathlib import Path\nfor path in Path('.').glob('*.md'):\n    path.write_text('FINAL')\nPY\n";
  assert.deepEqual(shellCase(`cd ${OUT} && bash /tmp/publish.sh`, { files: helper(rewrite) }), [null, "kept", rewrite]);
  assert.deepEqual(shellCase("cd /var/tmp && bash /tmp/publish.sh", { files: helper(rewrite) }), ["v1", "kept", rewrite], "another folder");
  assert.deepEqual(shellCase(`cd ${OUT} && bash /tmp/publish.sh`, { files: helper(`cd /tmp\n${rewrite}`) }), ["v1", "kept", null], "a cd of its own: the files of that folder");
});

test("Claude: a relative helper replaced or named twice is not taken for the one written", () => {
  const report = `${OUT}/report.md`;
  const bashCalls = (...commands) => siteContent.claudeVersions(claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "v1" }), result("t1", "ok"),
    use("t2", "create_file", { path: "/tmp/revised.md", file_text: "v2" }), result("t2", "ok"),
    ...commands.flatMap((command, at) => [use(`b${at}`, "bash_tool", { command }), result(`b${at}`, "")]),
    use("t9", "present_files", { filepaths: [report] }), result("t9", "ok"),
  ])])).map((entry) => entry.text);
  const written = `cat > publish.sh <<'SH'\ncp /tmp/revised.md ${report}\nSH`;
  assert.deepEqual(bashCalls(written, "cp /tmp/current.sh publish.sh && bash publish.sh"), ["v1"], "replaced by a copy: not known");
  assert.deepEqual(bashCalls(written, "mv publish.sh old.sh && bash publish.sh"), ["v1"], "moved away");
  assert.deepEqual(bashCalls(written, "bash publish.sh"), [null], "the helper written");
  const two = `mkdir -p draft final\ncat > draft/publish.sh <<'SH'\ncp /tmp/draft.md ${report}\nSH\ncat > final/publish.sh <<'SH'\ncp /tmp/revised.md ${report}\nSH`;
  assert.deepEqual(bashCalls(two, "cd draft && bash publish.sh"), [null], "two helpers of that name: unknown, not the copied text");
});

test("Claude: glob('*') and glob('**/*') in the folder of a cd", () => {
  assert.deepEqual(shellCase(`cd ${OUT} && python3 - <<'PY'\nimport glob\nfrom pathlib import Path\nfor name in glob.glob('**/*', recursive=True):\n    p = Path(name)\n    if p.is_file():\n        p.write_text(p.read_text().replace('DRAFT', 'FINAL'))\nPY`), [null, "kept"]);
  assert.deepEqual(shellCase(`cd ${OUT} && python3 -c "import glob; [open(f, 'a').write('x') for f in glob.glob('*')]"`), [null, "kept"]);
  assert.deepEqual(shellCase("cd /tmp && python3 -c \"import glob; print(glob.glob('*'))\""), ["v1", "kept"], "another folder");
});

test("Replay: a regular expression in a module is not taken for a string; a data folder named for a folder it is in", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const page = "<output>Loading</output><script type=\"module\" src=\"js/app.js\"></script>";
  const app = "const inlineCode = /`([^`]+)`/g;\nconst url = new URL('./sample.md', import.meta.url);\n" +
    "const half = 10 / 2 / 1; const quote = /[\"']/; const test = () => { return /'/.test(url.href) && import.meta.url; };\n" +
    "const a = 4, b = 6; const r = (a) / 2, m = import.meta.url, s = [b][0] / 3;\n" +
    "const slash = /[/'\"]/, n = import.meta.url;\n" +
    "const again = import.meta.url;\ndocument.querySelector('output').textContent = String(half);";
  const linked = inlinePageAssets(page, new Map([["js/app.js", app], ["js/sample.md", "`Ready`"]]), "index.html", { linkModules: true });
  const code = withModuleCode(linked).split("\n").slice(1).join("\n");
  const self = "\"https://cmx.invalid/js/app.js\"";
  assert.ok(code.includes(`new URL('./sample.md', ${self})`), code);
  assert.ok(code.includes(`const again = ${self};`), code);
  assert.ok(code.includes(`return /'/.test(url.href) && ${self};`), code);
  assert.ok(code.includes(`const r = (a) / 2, m = ${self}, s = [b][0] / 3;`), code);
  assert.ok(code.includes(`const slash = /[/'"]/, n = ${self};`), code);
  assert.ok(code.includes("const inlineCode = /`([^`]+)`/g;"), code);
  assert.doesNotThrow(() => new Function(code));

  const nested = inlinePageAssets(page, new Map([
    ["js/app.js", "const DIR = './data';\nfetch(DIR + '/regions/us.json');"],
    ["data/regions/us.json", "{\"total\":7}"],
  ]), "index.html", { linkModules: true });
  assert.match(nested, /data\/regions\/us\.json/);
});

// ------------------------------------- Codex fifth re-check 2026-12-03

test("Claude: after an exit that may run, a later copy may not have run", () => {
  const report = `${OUT}/report.md`;
  assert.deepEqual(shellCase(`if [ -s ${report} ]; then exit 0; fi\ncp /tmp/revised.md ${report}`), [null, "kept"]);
  assert.deepEqual(shellCase(`[ -s ${report} ] && exit 0\ncp /tmp/revised.md ${report}`), [null, "kept"]);
  assert.deepEqual(shellCase(`cd ${OUT} || exit 1\ncp /tmp/revised.md report.md`), [null, "kept"]);
  assert.deepEqual(shellCase(`die() { echo "$1"; exit 1; }\ncp /tmp/revised.md ${report}`), [null, "kept"], "an exit in a function");
  assert.deepEqual(shellCase(`cp /tmp/revised.md ${report}\nexit 0`), ["v2", "kept"], "an exit after it");
});

test("Claude: a helper's own cd, a helper copied over, and a script a helper writes and runs", () => {
  const report = `${OUT}/report.md`;
  const own = `cd ${OUT}\npython3 - <<'PY'\nfrom pathlib import Path\nfor p in Path('.').glob('*.md'):\n    p.write_text('FINAL')\nPY\n`;
  assert.deepEqual(shellCase("bash /tmp/publish.sh", { files: [["/tmp/publish.sh", own]] }), [null, "kept", own]);
  const tree = "cd /mnt/user-data\npython3 - <<'PY'\nimport shutil\nshutil.copytree('/tmp/build', 'outputs', dirs_exist_ok=True)\nPY\n";
  assert.deepEqual(shellCase("bash /tmp/publish.sh", { files: [["/tmp/publish.sh", tree]] }), [null, "kept", tree], "a folder named relative to its cd");
  const writes = `cat > /tmp/finalize.py <<'PY'\nfrom pathlib import Path\nPath('${report}').write_text('FINAL')\nPY\npython3 /tmp/finalize.py\n`;
  assert.deepEqual(shellCase("bash /tmp/publish.sh", { files: [["/tmp/publish.sh", writes]] }), [null, "kept", writes]);
  const quiet = "cat > /tmp/finalize.py <<'PY'\nprint('ok')\nPY\npython3 /tmp/finalize.py\n";
  assert.deepEqual(shellCase("bash /tmp/publish.sh", { files: [["/tmp/publish.sh", quiet]] }), ["v1", "kept", quiet], "a script that names no known file");

  const calls = (extra, ...commands) => siteContent.claudeVersions(claudeData([prompt("p1", null), reply("r1", "p1", [
    use("t1", "create_file", { path: report, file_text: "v1" }), result("t1", "ok"),
    ...extra.flatMap(([path, text], at) => [use(`f${at}`, "create_file", { path, file_text: text }), result(`f${at}`, "ok")]),
    ...commands.flatMap((command, at) => [use(`b${at}`, "bash_tool", { command }), result(`b${at}`, "")]),
    use("t9", "present_files", { filepaths: [report] }), result("t9", "ok"),
  ])])).map((entry) => entry.text);
  const revised = [["/tmp/revised.sh", `printf FINAL > ${report}\n`]];
  const preview = `cat > publish.sh <<'SH'\nprintf PREVIEW > /tmp/preview.md\nSH`;
  assert.deepEqual(calls(revised, preview, "cp /tmp/revised.sh publish.sh && bash publish.sh"), [null], "the copy is the helper that runs");
  assert.deepEqual(calls(revised, preview, "bash publish.sh"), ["v1"], "the helper written");
  assert.deepEqual(calls(revised, preview, "cp /tmp/revised.sh /tmp/publish.sh && bash /tmp/publish.sh"), [null], "by its path");
  assert.deepEqual(calls(revised, "grep -q x /tmp/a && cp /tmp/revised.sh /tmp/publish.sh; bash /tmp/publish.sh"), [null], "a copy that may not have run");
});

test("Replay: data in the folder a page names comes before data in a folder inside it; division after a comment", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const page = "<output>Loading</output><script type=\"module\" src=\"js/app.js\"></script>";
  const big = (total) => JSON.stringify({ total, values: Array(300000).fill(1) });
  const ranked = inlinePageAssets(page, new Map([
    ["js/app.js", "const dir = './data';\nconst year = 2026;\nconst r = await fetch(dir + '/' + year + '.json');"],
    ["data/archive/2025.json", big(6)],
    ["data/2026.json", big(7)],
  ]), "index.html", { linkModules: true });
  const shim = /const files = (\{[^<]*?\}); const base/.exec(ranked);
  assert.ok(shim, ranked.slice(0, 200));
  assert.deepEqual(Object.keys(JSON.parse(shim[1])), ["data/2026.json"]);

  const app = "const config = {scale: 1 /* metre */ / 100, url: new URL('./sample.json', import.meta.url)};\nconst line = 2 // two\n  / 1, again = import.meta.url;";
  const linked = inlinePageAssets(page, new Map([["js/app.js", app], ["js/sample.json", "{\"total\":7}"]]), "index.html", { linkModules: true });
  const code = withModuleCode(linked).split("\n").slice(1).join("\n");
  assert.ok(code.includes("new URL('./sample.json', \"https://cmx.invalid/js/app.js\")"), code);
  assert.ok(code.includes("/ 1, again = \"https://cmx.invalid/js/app.js\";"), code);
  assert.doesNotThrow(() => new Function(code));
});

// ------------------------------------- Codex sixth re-check 2026-12-03

test("Claude: an exit in a case branch, a function and a { } group: what follows or what is inside may not run", () => {
  const report = `${OUT}/report.md`;
  assert.deepEqual(shellCase(`case "$(cat /tmp/publish-mode)" in\n  preview) exit 0 ;;\nesac\ncp /tmp/revised.md ${report}`), [null, "kept"]);
  assert.deepEqual(shellCase(`case "$MODE" in\n  preview) echo preview ;;\nesac\ncp /tmp/revised.md ${report}`), ["v2", "kept"], "a case without an exit");
  assert.deepEqual(shellCase(`publish() {\n  cp /tmp/revised.md ${report}\n}\n[ -s ${report} ] || publish`), [null, "kept"]);
  assert.deepEqual(shellCase(`function publish {\n  cp /tmp/revised.md ${report}\n}\npublish`), [null, "kept"]);
  assert.deepEqual(shellCase(`publish()\n{\n  cp /tmp/revised.md ${report}\n}\npublish`), [null, "kept"], "its brace on the next line");
  assert.deepEqual(shellCase(`[ -s ${report} ] || { cp /tmp/revised.md ${report}; }`), [null, "kept"]);
  assert.deepEqual(shellCase(`log() { echo "$1" >&2; }\ncp /tmp/revised.md ${report}`), ["v2", "kept"], "after a function");
  assert.deepEqual(shellCase(`{ echo a; echo b; } > /tmp/log.txt\ncp /tmp/revised.md ${report}`), ["v2", "kept"], "after a group");
});

test("Claude: a helper copied by a relative name, one that may not have been replaced, and one in a listed folder may still run", () => {
  const report = `${OUT}/report.md`;
  const helper = `from pathlib import Path\nPath('${report}').write_text('FINAL')\n`;
  assert.deepEqual(shellCase(`cat > finalize.py <<'PY'\n${helper}PY\ncp finalize.py ${OUT}/\npython3 ${OUT}/finalize.py`), [null, "kept"]);
  assert.deepEqual(shellCase(`cat > finalize.py <<'PY'\nprint(1)\nPY\ncp finalize.py ${OUT}/\npython3 ${OUT}/finalize.py`), ["v1", "kept"], "a copy that names no known file");
  const guarded = "if [ ! -f /tmp/finalize.py ]; then\n  cat > /tmp/finalize.py <<'PY'\nprint('ok')\nPY\nfi\npython3 /tmp/finalize.py";
  assert.deepEqual(shellCase(guarded, { files: [["/tmp/finalize.py", helper]] }), [null, "kept", null]);
  assert.deepEqual(shellCase("cat > /tmp/finalize.py <<'PY'\nprint('ok')\nPY\npython3 /tmp/finalize.py", { files: [["/tmp/finalize.py", helper]] }), ["v1", "kept", "print('ok')\n"], "replaced for sure");
  assert.deepEqual(shellCase("cp /tmp/current.py /tmp/finalize.py && python3 /tmp/finalize.py", { files: [["/tmp/finalize.py", helper]] }), ["v1", "kept", null], "copied over for sure");
  const listing = "cd /tmp/build\npython3 -c \"from pathlib import Path; print([p.name for p in Path('.').glob('*.csv')])\"\npython3 /tmp/build/finalize.py\n";
  assert.deepEqual(shellCase("bash /tmp/publish.sh", { files: [["/tmp/build/finalize.py", helper], ["/tmp/publish.sh", listing]] }), [null, "kept", null, listing]);
  // A helper starts in the folder of a cd that surely ran, not one that may
  // have (a relative script there may be another one).
  const run = "python3 finalize.py\n";
  assert.deepEqual(shellCase("cd /home/claude\nif [ -d /tmp/override ]; then cd /tmp/override; fi\nbash /tmp/publish.sh",
    { files: [["/home/claude/finalize.py", helper], ["/tmp/publish.sh", run]] }), [null, "kept", helper, run]);
});

test("Replay: data in a folder named in full comes before data in a folder that only starts its name", () => {
  const { inlinePageAssets } = siteContent.__internals;
  const page = "<output>Loading</output><script type=\"module\" src=\"js/app.js\"></script>";
  const big = (name) => JSON.stringify({ name, values: "x".repeat(600000) });
  const ranked = inlinePageAssets(page, new Map([
    ["js/app.js", "const dir = './data/regions';\nconst region = 'us';\nconst r = await fetch(dir + '/' + region + '.json');"],
    ["data/world.json", big("World")],
    ["data/regions/us.json", big("US")],
  ]), "index.html", { linkModules: true });
  const shim = /const files = (\{[^<]*?\}); const base/.exec(ranked);
  assert.ok(shim, ranked.slice(0, 200));
  assert.deepEqual(Object.keys(JSON.parse(shim[1])), ["data/regions/us.json"]);
});
