const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const exporter = require("../src/exporter-core.js");
const { JSDOM } = require("./dom-helpers.js");

const exportedAt = "2026-01-01T00:00:00Z";
const url = "https://chatgpt.com/c/headings";

function headingDocument(t, firstLevel = 1) {
  const headings = Array.from({ length: 4 }, (_, index) => `<h${firstLevel + index}>Section ${index + 1}</h${firstLevel + index}>`).join("");
  const dom = new JSDOM(
    `<title>Hierarchy</title><main><article data-message-author-role="user"><p>Question</p></article>` +
      `<article data-message-author-role="assistant"><div class="markdown">${headings}` +
      `<pre><code class="language-md"># Code one\n#### Code four</code></pre>` +
      `<blockquote><pre><code># Quoted code</code></pre></blockquote>` +
      `</div></article></main>`,
    { url },
  );
  t.after(() => dom.window.close());
  return dom.window.document;
}

test("default turn headings keep the exact existing Markdown output", (t) => {
  const conversation = exporter.extractConversation(headingDocument(t));
  assert.equal(conversation.boldTurnLabels, false);
  assert.equal(exporter.serializeMarkdown(conversation, { exportedAt }), [
    "# Hierarchy", "", `- Source: ${url}`, "- Exported: 2026-01-01T00:00:00Z", "- Site: ChatGPT", "",
    "## Round 1", "", "### User", "", "Question", "", "### Assistant", "",
    "#### Section 1", "", "##### Section 2", "", "###### Section 3", "", "###### Section 4", "",
    "```md", "# Code one", "#### Code four", "```", "", "> ```", "> # Quoted code", "> ```", "",
  ].join("\n"));
});

for (const boldTurnLabels of [false, true]) {
  test(`extraction records boldTurnLabels=${boldTurnLabels} and serialization cannot override it`, (t) => {
    const conversation = exporter.extractConversation(headingDocument(t), { boldTurnLabels });
    conversation.warnings.push("Sample warning");
    assert.equal(conversation.headingsNormalized, true);
    assert.equal(conversation.boldTurnLabels, boldTurnLabels);
    const markdown = exporter.serializeMarkdown(conversation, { exportedAt });
    assert.equal(exporter.serializeMarkdown(conversation, { exportedAt, boldTurnLabels: !boldTurnLabels }), markdown);
    assert.match(markdown, /^# Hierarchy$/m);
    assert.match(markdown, /^## Export Warnings\n\n- Sample warning$/m);
    assert.match(markdown, /```md\n# Code one\n#### Code four\n```/);
    assert.match(markdown, /> ```\n> # Quoted code\n> ```/);
    for (let index = 0; index < 4; index += 1) {
      const level = boldTurnLabels ? index + 2 : Math.min(index + 4, 6);
      assert.ok(markdown.includes(`${"#".repeat(level)} Section ${index + 1}\n`));
    }
    if (boldTurnLabels) {
      assert.match(markdown, /^\*\*Round 1\*\*\n\n\*\*User\*\*\n\nQuestion\n\n\*\*Assistant\*\*$/m);
      assert.doesNotMatch(markdown, /^## Round|^### (User|Assistant)$/m);
    } else {
      assert.match(markdown, /^## Round 1\n\n### User\n\nQuestion\n\n### Assistant$/m);
    }
  });

  test(`raw conversations normalize per message with boldTurnLabels=${boldTurnLabels}`, () => {
    const conversation = {
      title: "Raw headings", url, warnings: ["Check output"], headingsNormalized: false,
      messages: [
        { role: "System", markdown: "Instructions" },
        { role: "User", markdown: "# One\n\n## Two\n\n### Three\n\n#### Four\n\n```md\n# Code\n```" },
        { role: "Tool", markdown: "### Deep start\n\n###### Deep end\n\n> ```md\n> # Code\n> ```" },
        { role: "Assistant", markdown: "" },
        { role: "User", markdown: "Next" },
      ],
    };
    const markdown = exporter.serializeMarkdown(conversation, { exportedAt, boldTurnLabels });
    const prefix = boldTurnLabels ? "##" : "####";
    assert.match(markdown, new RegExp(`^${prefix} One$`, "m"));
    // Bold mode only ever shifts headings down, so a message starting at h3 keeps its levels.
    assert.match(markdown, boldTurnLabels ? /^### Deep start$/m : /^#### Deep start$/m);
    assert.match(markdown, /^###### Deep end$/m);
    assert.match(markdown, /```md\n# Code\n```/);
    assert.match(markdown, /> ```md\n> # Code\n> ```/);
    for (const role of ["System", "User", "Tool", "Assistant"]) {
      assert.ok(markdown.includes(boldTurnLabels ? `**${role}**\n` : `### ${role}\n`));
    }
    assert.ok(markdown.includes(boldTurnLabels ? "**Round 2**\n" : "## Round 2\n"));
    assert.match(markdown, /^_\(empty message\)_$/m);
    assert.match(markdown, /^## Export Warnings$/m);
  });
}

test("bold mode keeps a message beginning at h3 at its own distinct levels", (t) => {
  const conversation = exporter.extractConversation(headingDocument(t, 3), { boldTurnLabels: true });
  assert.match(conversation.messages[1].markdown, /^### Section 1\n\n#### Section 2\n\n##### Section 3\n\n###### Section 4/);
});

// Headings deeper than a list item's first line (here under the 5-wide "100.")
// are not recognised as headings by the line scan, so they are never shifted.
// Lifting the recognised ones would put the outer h4 above the inner h3.
test("bold mode never lifts headings above list-nested headings it cannot shift", (t) => {
  const dom = new JSDOM(
    `<title>Lists</title><main><article data-message-author-role="user"><p>Question</p></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><h4>Outer</h4>` +
      `<ol start="100"><li><p>Item</p><h3>Inner</h3></li></ol></div></article></main>`,
    { url },
  );
  t.after(() => dom.window.close());
  for (const boldTurnLabels of [false, true]) {
    const conversation = exporter.extractConversation(dom.window.document, { boldTurnLabels });
    assert.equal(conversation.messages[1].markdown, "#### Outer\n\n100. Item\n\n     ### Inner");
  }
});

test("legacy normalized conversations without a style record keep heading labels", () => {
  const markdown = exporter.serializeMarkdown({
    title: "Legacy", url, headingsNormalized: true,
    messages: [{ role: "Assistant", markdown: "#### Already normalized" }],
  }, { exportedAt, boldTurnLabels: true });
  assert.match(markdown, /^### Assistant\n\n#### Already normalized$/m);
});

for (const [site, pageUrl] of [
  ["chatgpt", "https://chatgpt.com/c/sample"],
  ["claude", "https://claude.ai/chat/sample"],
  ["kimi", "https://www.kimi.com/chat/sample"],
  ["deepseek", "https://chat.deepseek.com/a/chat/s/sample"],
  ["gemini", "https://gemini.google.com/app/sample"],
]) {
  test(`${site} live and snapshot paths agree with bold labels on`, (t) => {
    const dom = new JSDOM(fs.readFileSync(path.join(__dirname, "fixtures", `${site}-sample.html`), "utf8"), { url: pageUrl });
    t.after(() => dom.window.close());
    const document = dom.window.document;
    const snapshots = exporter.listConversationTurns(document).map((turn) => ({ role: turn.role, clone: turn.node.cloneNode(true) }));
    const live = exporter.extractConversation(document, { boldTurnLabels: true });
    const snap = exporter.extractConversation(document, { boldTurnLabels: true, snapshots });
    assert.ok(snap.messages.length > 0);
    assert.equal(snap.boldTurnLabels, true);
    assert.deepEqual(snap.messages, live.messages);
    assert.equal(exporter.serializeMarkdown(snap, { exportedAt }), exporter.serializeMarkdown(live, { exportedAt }));
    assert.match(exporter.serializeMarkdown(snap, { exportedAt }), /^\*\*Round 1\*\*$/m);
  });
}
