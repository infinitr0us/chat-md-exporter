const assert = require("node:assert/strict");
const test = require("node:test");

const exporter = require("../src/exporter-core.js");
const siteContent = require("../src/site-content.js");
const htmlExport = require("../src/html-export.js");
const { libraries } = require("./html-helpers.js");
const { JSDOM } = require("./dom-helpers.js");

// ChatGPT's component layout (data-d-component), which some browsers get in
// place of the classic one. The markup and the data copy the shapes of a real
// page (read 2026-12-26) with invented "Orbit Notes" content.

const URL_CHAT = "https://chatgpt.com/c/00000000-0000-4000-8000-0000000000d1";
const REPLY = "00000000-0000-4000-8000-0000000000a1";

const chip = (name, more = 0) =>
  `<span data-d-text-flow="" data-d-component="text" data-d-inline=""><span aria-label="${name}${more ? ` +${more}` : ""}" data-d-component="popover-trigger" data-d-inline="" role="button" tabindex="0" type="button" aria-haspopup="dialog" data-state="closed">` +
  `<span data-d-component="box" data-d-inline=""><div data-pill="" data-d-component="badge"><span><div data-d-component="favicon" role="presentation"><img draggable="false" src="https://www.google.com/s2/favicons?domain=https://example.org&amp;sz=32"></div></span>` +
  `<span><span data-d-text-flow="" data-d-component="text" data-d-inline="">${name}</span></span>${more ? `<span><span data-d-text-flow="" data-d-component="text" data-d-inline="">+${more}</span></span>` : ""}</div></span></span></span>`;
// The page builds a chip's <div> inside a <p> in script, which the HTML parser
// does not allow: load() turns these into real paragraphs after parsing.
const paragraph = (html) => `<x-p data-d-text-flow="" data-d-component="text">${html}</x-p>`;

function page(replyHtml) {
  return `<main><article data-message-author-role="user" data-message-id="u1"><div class="whitespace-pre-wrap">Hi, I would like to ask for your help to plan the Orbit Notes launch.</div></article>` +
    `<article data-message-author-role="assistant" data-message-id="${REPLY}"><div class="markdown prose"><div dir="auto" data-dil-response="" data-dil-message-id="${REPLY}">${replyHtml}</div></div></article></main>`;
}

function load(t, html) {
  const dom = new JSDOM(`<!doctype html><html><head><title>Orbit</title></head><body>${html}</body></html>`, { url: URL_CHAT });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  for (const slot of document.querySelectorAll("x-p")) {
    const element = document.createElement("p");
    for (const { name, value } of slot.attributes) {
      element.setAttribute(name, value);
    }
    element.append(...slot.childNodes);
    slot.replaceWith(element);
  }
  return document;
}

function extract(document, options = {}) {
  return exporter.extractConversation(document, { title: "Orbit", url: URL_CHAT, ...options });
}

const refParts = (ref) => {
  const [, turn, type, index] = /^turn(\d+)([a-z]+)(\d+)$/.exec(ref) || [];
  return turn ? { turn_index: Number(turn), ref_type: type, ref_index: Number(index) } : ref;
};
const source = (ref, name, url, refs = [ref]) => ({ ref_id: ref, refs: refs.map(refParts), source_label: name, source_name: name, title: `${name} page`, url, snippet: null });
const cite = (...items) => ({ componentName: "Cite", status: "resolved", state: { active_index: 0, sources_title: `${items.length} Sources`, items } });

function data(text, results, id = REPLY) {
  return {
    current_node: id,
    mapping: {
      u1: { parent: null, message: { id: "u1", author: { role: "user" }, content: { parts: ["Hi"] } } },
      [id]: { parent: "u1", message: {
        id,
        author: { role: "assistant" },
        content: { content_type: "text", parts: [text] },
        metadata: { model_dil_v2: { appData: { opGenui: { componentResults: Object.fromEntries(results.map((result, index) => [`r${index}`, result])) } } } },
      } },
    },
  };
}

const unlinked = (conversation) => conversation.warnings.filter((warning) => /cited source/.test(warning));

test("citations: the sources each <Cite> tag names, in reply order", () => {
  const stored = data([
    "Launch in May. <Cite refs={[\"turn1search4\",\"turn1search2\"]}/>",
    "Budget is fixed. <Cite ref=\"turn2search7\"/>",
    "```jsx\n<Cite ref=\"turn0search0\"/>\n```\nWrite `<Cite ref=\"...\"/>` for a source.",
    "<caption>Fares <Cite ref='turn2search7' /></caption>",
    "Unknown <Cite ref=\"turn9search9\"/> and empty <Cite refs={[]}/>.",
  ].join("\n\n"), [
    // Not in the order of the text; the two single citations share one entry.
    cite(source("turn2search7", "Orbit Bank", "https://bank.example/rates?year=2026")),
    cite(source("turn1search4", "Orbit Hall", "https://hall.example/faq"), source("turn1search2", "Orbit Cafe", "https://cafe.example/")),
    { componentName: "Link", state: { url: "https://link.example/", title: "Link" } },
  ]);
  const bank = { messageId: REPLY, name: "Orbit Bank", more: 0, url: "https://bank.example/rates?year=2026" };
  assert.deepEqual(siteContent.chatGptCitations(stored), [
    { messageId: REPLY, name: "Orbit Hall", more: 1, url: "https://hall.example/faq" }, bank, bank,
  ]);
});

test("citations: two references to one page share a source; an address that is no web page is left out", () => {
  const stored = data("One <Cite refs={[\"turn1search0\",\"turn2news4\",\"turn1search3\"]}/> two <Cite ref=\"turn1search0\"/> three <Cite ref=\"turn0file1\"/>", [
    cite(source("turn1search0", "Hall", "https://hall.example/one", ["turn1search0", "turn2news4"]), source("turn1search3", "Cafe", "https://cafe.example/")),
    cite(source("turn1search0", "Hall", "https://hall.example/one")),
    cite(source("turn0file1", "notes.pdf", "javascript:alert(1)")),
  ]);
  assert.deepEqual(siteContent.chatGptCitations(stored).map((entry) => [entry.name, entry.more, entry.url]), [
    ["Hall", 1, "https://hall.example/one"], ["Hall", 0, "https://hall.example/one"], ["notes.pdf", 0, ""],
  ]);
});

test("citations: code around a citation does not hide it", () => {
  // The fence opens on a list item's own line, and closes on one of its own.
  const stored = data("Old. <Cite ref=\"a\"/>\n\n1. ```sh\n   npm install orbit\n   ```\n\nA \\` tick <Cite ref=\"b\"/> and \\` another.", [
    cite(source("a", "Orbit", "https://orbit.example/1")), cite(source("b", "Orbit", "https://orbit.example/2")),
  ]);
  assert.deepEqual(siteContent.chatGptCitations(stored).map((entry) => entry.url), ["https://orbit.example/1", "https://orbit.example/2"]);
});

test("citations: the same sources in another order are another citation", () => {
  const one = source("a", "Orbit", "https://orbit.example/1");
  const two = source("b", "Orbit", "https://orbit.example/2");
  const urls = (text, results) => siteContent.chatGptCitations(data(text, results)).map((entry) => entry.url);
  const text = "First <Cite refs={[\"a\",\"b\"]}/> second <Cite refs={[\"b\",\"a\"]}/>";
  assert.deepEqual(urls(text, [cite(two, one), cite(one, two)]), ["https://orbit.example/1", "https://orbit.example/2"]);
  // One entry for both orders is the one the page shows for both.
  assert.deepEqual(urls(text, [cite(one, two)]), ["https://orbit.example/1", "https://orbit.example/1"]);
});

test("citations: classic conversations and odd data give none", () => {
  const classic = data("Text citeturn1search4", []);
  delete classic.mapping[REPLY].message.metadata;
  assert.deepEqual(siteContent.chatGptCitations(classic), []);
  assert.deepEqual(siteContent.chatGptCitations(null), []);
  assert.deepEqual(siteContent.chatGptCitations(data("<Cite ref=\"a\"/>", [null, { componentName: "Cite" }, cite(), cite(null)])), []);
});

test("citations: a chip becomes a link to its first source, in Markdown and HTML", (t) => {
  const document = load(t, page(paragraph(`Launch in May. ${chip("Orbit Hall", 2)}`) + paragraph(`Fares are fixed. ${chip("Orbit [Bank]")}`)));
  assert.equal(exporter.hasContentCards(document, "chatgpt"), true);
  const supplements = { chatgptMaps: [], chatgptFiles: [], chatgptCitations: [
    { messageId: REPLY, name: "Orbit Hall", more: 2, url: "https://hall.example/faq?a=1" },
    { messageId: REPLY, name: "Orbit [Bank]", more: 0, url: "https://bank.example/rates_(2026)" },
  ] };
  const conversation = extract(document, { supplements });
  assert.equal(conversation.messages[1].markdown,
    "Launch in May. [Orbit Hall](https://hall.example/faq?a=1)\n\nFares are fixed. [Orbit \\[Bank\\]](https://bank.example/rates_(2026))");
  assert.deepEqual(unlinked(conversation), []);

  const { html } = htmlExport.serializeHtml(extract(document, { supplements, target: "html" }), { ...libraries(), exportedAt: "2026-01-01T00:00:00Z" });
  assert.match(html, /<a href="https:\/\/hall\.example\/faq\?a=1"[^>]*>Orbit Hall<\/a>/);
  assert.doesNotMatch(html, /favicons/);
});

test("citations: chips of one name and count take their addresses by place, within their message", (t) => {
  const document = load(t, page(paragraph(`One ${chip("Hall", 1)} two ${chip("Cafe")} three ${chip("Hall", 1)} four ${chip("Hall")}`)));
  const entry = (name, more, url, messageId = REPLY) => ({ messageId, name, more, url });
  const conversation = extract(document, { supplements: { chatgptCitations: [
    entry("Hall", 1, "https://other.example/", "other"),
    entry("Hall", 1, "https://hall.example/1"),
    entry("Cafe", 0, "https://cafe.example/"),
    entry("Hall", 1, "https://hall.example/2"),
    entry("Hall", 0, "https://hall.example/3"),
  ] } });
  assert.equal(conversation.messages[1].markdown,
    "One [Hall](https://hall.example/1) two [Cafe](https://cafe.example/) three [Hall](https://hall.example/2) four [Hall](https://hall.example/3)");
});

test("citations: an uncertain address is never guessed: the name stays, with a warning", (t) => {
  const document = load(t, page(paragraph(`One ${chip("Hall", 1)} two ${chip("Cafe")} three ${chip("Bank")}`)));
  const entry = (name, more, url) => ({ messageId: REPLY, name, more, url });
  const conversation = extract(document, { supplements: { chatgptCitations: [
    // The page shows one of these two, and which one is unknown.
    entry("Hall", 1, "https://hall.example/1"),
    entry("Hall", 1, "https://hall.example/2"),
    // Two in the data and one on the page, but only one address.
    entry("Cafe", 0, "https://cafe.example/"),
    entry("Cafe", 0, "https://cafe.example/"),
    // Another count: not the same citation.
    entry("Bank", 3, "https://bank.example/"),
  ] } });
  assert.equal(conversation.messages[1].markdown, "One Hall two [Cafe](https://cafe.example/) three Bank");
  assert.equal(unlinked(conversation).length, 1);
  assert.match(unlinked(conversation)[0], /^2 cited sources are exported as their names only, without their links/);
});

test("citations: a chip the data does not account for never takes the address of another of its name", (t) => {
  const html = page(paragraph(`May ${chip("Journal")} June ${chip("Journal")} July ${chip("Hall")}`));
  const entry = (name, url) => ({ messageId: REPLY, name, more: 0, url });
  for (const known of [[entry("Journal", "https://journal.example/1")], [entry("Journal", "")]]) {
    const conversation = extract(load(t, html), { supplements: { chatgptCitations: [...known, entry("Hall", "https://hall.example/")] } });
    assert.equal(conversation.messages[1].markdown, "May Journal June Journal July [Hall](https://hall.example/)");
    assert.match(unlinked(conversation)[0], /^2 cited sources/);
  }
  const twice = extract(load(t, html), { supplements: { chatgptCitations: [
    entry("Journal", "https://journal.example/1"), entry("Journal", "https://journal.example/1"), entry("Hall", "https://hall.example/"),
  ] } });
  assert.equal(twice.messages[1].markdown,
    "May [Journal](https://journal.example/1) June [Journal](https://journal.example/1) July [Hall](https://hall.example/)");
});

test("citations: without the conversation's data the names stay, and the export says so", (t) => {
  const document = load(t, page(paragraph(`Launch in May. ${chip("Orbit_Hall_", 2)}`)));
  const conversation = extract(document, { supplements: { unavailable: true } });
  assert.equal(conversation.messages[1].markdown, "Launch in May. Orbit_Hall\\_");
  assert.match(unlinked(conversation)[0], /^1 cited source is exported as its name only.*could not read the conversation's data from ChatGPT/);
  // A source with no web address (an uploaded file) is no loss to report.
  const file = extract(document, { supplements: { chatgptCitations: [{ messageId: REPLY, name: "Orbit_Hall_", more: 2, url: "" }] } });
  assert.deepEqual(unlinked(file), []);
});

test("citations: popovers that are not source chips keep their own rendering", (t) => {
  const document = load(t, page(paragraph(
    `See the <span data-d-component="popover-trigger" role="presentation" type="button"><a data-d-component="link" href="https://planner.example/trip"><span data-d-component="text">Trip Planner</span></a></span>` +
    ` and <span data-d-component="popover-trigger" role="button"><span data-d-component="text">Orbit Hall</span></span>.`,
  )));
  assert.equal(exporter.hasContentCards(document, "chatgpt"), false);
  const conversation = extract(document, { supplements: { chatgptCitations: [] } });
  assert.equal(conversation.messages[1].markdown, "See the [Trip Planner](https://planner.example/trip) and Orbit Hall.");
  assert.deepEqual(unlinked(conversation), []);
});

const checkRow = (label, state = "false") =>
  `<div data-has-label="" data-orientation="left"><button type="button" role="checkbox" aria-checked="${state}" value="on" data-d-component="checkbox"></button><label for="x"><span data-d-component="label">${label}</span></label></div>`;

test("a checklist exports as a task list", (t) => {
  const document = load(t, page(
    `<div data-d-component="card"><div data-d-component="row">${paragraph("<span data-d-component=\"text\" data-d-default-strong=\"\"><strong>Launch checklist</strong></span>")}<div data-d-component="spacer"></div><span data-d-component="caption">1/3</span></div>` +
    `<div data-d-component="box"><div data-d-component="box"></div></div>` +
    `${checkRow("Book the hall")}${checkRow("Send <strong>all</strong> invites", "true")}${checkRow("Save 2 * 3 seats")}</div>${paragraph("Done.")}`,
  ));
  assert.equal(extract(document).messages[1].markdown, [
    "**Launch checklist**", "", "1/3", "",
    "- [ ] Book the hall", "- [x] Send **all** invites", "- [ ] Save 2 \\* 3 seats", "",
    "Done.",
  ].join("\n"));
  const { html } = htmlExport.serializeHtml(extract(document, { target: "html" }), { ...libraries(), exportedAt: "2026-01-01T00:00:00Z" });
  assert.match(html, /<li>\[x\] Send <strong>all<\/strong> invites<\/li>/);
});

test("a title loses only the bold the layout adds", (t) => {
  const document = load(t, page(
    `<h2 data-d-component="title" data-d-size="lg"><strong>1. Launch <em>day</em></strong></h2>` +
    `<h3 data-d-component="title"><strong>Bold</strong> start</h3>` +
    `<h2><strong>Not this layout</strong></h2>`,
  ));
  assert.equal(extract(document).messages[1].markdown, "#### 1. Launch *day*\n\n##### **Bold** start\n\n#### **Not this layout**");
});
