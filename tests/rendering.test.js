// Regression tests for Markdown rendering fidelity (review 2026-09-23, findings
// H1/H2/H4/H5/H6, M1–M7, L1/L3/L4). Each builds a small DOM in the shape of a real
// site and asserts on the exact Markdown produced.
const assert = require("node:assert/strict");
const test = require("node:test");

const exporter = require("../src/exporter-core.js");
const { JSDOM } = require("./dom-helpers.js");

// Render one assistant message (ChatGPT-shaped page) and return its Markdown.
function renderAssistant(innerHtml, url = "https://chatgpt.com/c/render") {
  const dom = new JSDOM(
    `<main><article data-message-author-role="user"><p>q</p></article>` +
      `<article data-message-author-role="assistant"><div class="markdown prose">${innerHtml}</div></article></main>`,
    { url },
  );
  const conversation = exporter.extractConversation(dom.window.document, { url });
  return conversation.messages.find((m) => m.role === "Assistant").markdown;
}

function extract(html, url, options = {}) {
  const dom = new JSDOM(html, { url });
  return exporter.extractConversation(dom.window.document, { url, ...options });
}

test("tight nested lists put the child list on its own indented line", () => {
  const markdown = renderAssistant("<ul><li>Parent<ul><li>Child</li></ul></li><li>Next</li></ul>");
  assert.equal(markdown, "- Parent\n  - Child\n- Next");
});

test("content nested under a numbered item is indented to the marker width, and start= is kept", () => {
  const nested = renderAssistant("<ol><li><p>Step one</p><ul><li>detail</li></ul></li><li><p>Step two</p></li></ol>");
  assert.match(nested, /^1\. Step one\n\n {3}- detail\n2\. Step two$/);

  const tenth = renderAssistant(`<ol start="10"><li><p>Ten</p><ul><li>sub</li></ul></li></ol>`);
  assert.match(tenth, /^10\. Ten\n\n {4}- sub$/, "a two-digit marker needs a 4-space continuation");

  const resumed = renderAssistant(`<ol start="3"><li>third</li><li>fourth</li></ol>`);
  assert.equal(resumed, "3. third\n4. fourth");
});

test("horizontal rules, strikethrough, sub/superscript, task lists, and details render", () => {
  const markdown = renderAssistant(
    "<p>above</p><hr><p><del>old</del> new x<sup>2</sup> H<sub>2</sub>O</p>" +
      `<ul><li><input type="checkbox" checked disabled> done</li><li><input type="checkbox" disabled> todo</li></ul>` +
      "<details><summary>More</summary><p>Hidden body</p></details>",
  );
  assert.match(markdown, /above\n\n---\n\n~~old~~ new x<sup>2<\/sup> H<sub>2<\/sub>O/);
  assert.match(markdown, /- \[x\] done\n- \[ \] todo/);
  assert.match(markdown, /\*\*More\*\*\n\nHidden body/);
});

test("<br> becomes a Markdown hard break, but not at the edge of a block", () => {
  assert.equal(renderAssistant("<p>Line one<br>Line two<br></p>"), "Line one\\\nLine two");
});

test("table cells with line breaks or several paragraphs stay on one row", () => {
  const markdown = renderAssistant(
    "<table><tr><th>k</th><th>v</th></tr><tr><td>a</td><td>one<br>two</td></tr><tr><td>b</td><td><p>p1</p><p>p2</p></td></tr></table>",
  );
  assert.match(markdown, /^\| a \| one<br>two \|$/m);
  assert.match(markdown, /^\| b \| p1<br>p2 \|$/m);
});

test("code inside nested lists and blockquotes is never rewritten, and real headings shift correctly", () => {
  const nested = renderAssistant(
    `<ol><li><p>Install</p><ul><li><p>Run:</p><pre><code class="language-bash">    # indented comment\npip install x\n\n\n# another</code></pre></li></ul></li></ol><h2>Real heading</h2>`,
  );
  assert.match(nested, /\n {5}```bash\n {9}# indented comment\n {5}pip install x\n\n\n {5}# another\n {5}```\n/);
  assert.match(nested, /^#### Real heading$/m, "an h2 is the shallowest real heading, so it lands at level 4");
  assert.doesNotMatch(nested, /#### indented comment|#### another/);

  const quoted = renderAssistant(`<blockquote><pre><code class="language-python"># comment\nx = 1</code></pre></blockquote><h3>Section</h3>`);
  assert.match(quoted, /^> ```python\n> # comment\n> x = 1\n> ```$/m);
  assert.match(quoted, /^#### Section$/m);
});

test("literal Markdown and HTML characters in prose are escaped; readable text is not", () => {
  const markdown = renderAssistant(
    "<p>Use the &lt;script&gt; tag, a * b, _init_ and $5, snake_case_name, C:\\temp and ~~not struck~~.</p>" +
      "<p># not a heading</p><p>1. not a list</p><p>- not a bullet</p><h2>1. Overview</h2>",
  );
  assert.match(markdown, /Use the \\<script> tag, a \\\* b, \\_init\\_ and \\\$5, snake_case_name, C:\\temp and \\~\\~not struck\\~\\~\./);
  assert.match(markdown, /^\\# not a heading$/m);
  assert.match(markdown, /^1\\\. not a list$/m);
  assert.match(markdown, /^\\- not a bullet$/m);
  assert.match(markdown, /^#### 1\. Overview$/m, "heading text is not line-start escaped");
});

test("whitespace just inside emphasis moves outside the markers", () => {
  assert.equal(
    renderAssistant("<p>This is <strong>important: </strong>stuff and <em> spaced </em>words.</p>"),
    "This is **important:** stuff and *spaced* words.",
  );
});

test("links resolve relative URLs, wrap awkward destinations, and keep images inside links", () => {
  const markdown = renderAssistant(
    `<p><a href="/relative/path">rel</a> <a href="https://x.test/a b">sp</a> <a href="https://x.test"><img src="https://x.test/i.png" alt="logo"></a> <img src="blob:https://chatgpt.com/123" alt="upload"></p>`,
  );
  assert.match(markdown, /\[rel\]\(https:\/\/chatgpt\.com\/relative\/path\)/);
  assert.match(markdown, /\[sp\]\(<https:\/\/x\.test\/a%20b>\)/);
  assert.match(markdown, /\[!\[logo\]\(https:\/\/x\.test\/i\.png\)\]\(https:\/\/x\.test\)/);
  assert.match(markdown, /\[image: upload\]/, "blob: images are session-local, so keep a placeholder");
});

test("pre-wrap user messages keep their line breaks and indentation verbatim", () => {
  const conversation = extract(
    `<main><article data-message-author-role="user"><div class="whitespace-pre-wrap">Please fix:\ndef f(x):\n    return x * 2   # doubles\n\n- keep *this* literal</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>ok</p></div></article></main>`,
    "https://chatgpt.com/c/prewrap",
  );
  assert.equal(conversation.messages[0].markdown, "Please fix:\ndef f(x):\n    return x * 2   # doubles\n\n- keep *this* literal");
});

test("DeepSeek and Kimi user text (pre-wrap via stylesheet, no class hint) keeps its lines", () => {
  const deepseek = extract(
    `<div class="ds-virtual-list-items"><div data-virtual-list-item-key="1"><div class="ds-message"><div class="fbb737a4"><div class="ds-collapsible-text"><div><span>Check:\n\`\`\`yaml\nflags:\n  - --dry-run\n\`\`\`</span></div></div></div></div></div></div>`,
    "https://chat.deepseek.com/a/chat/s/pre",
  );
  assert.equal(deepseek.messages[0].markdown, "Check:\n```yaml\nflags:\n  - --dry-run\n```");

  const kimi = extract(
    `<div class="chat-content-item chat-content-item-user" data-archer-id="k1"><div class="user-content">line one\n  indented two</div></div>`,
    "https://www.kimi.com/chat/pre",
  );
  assert.equal(kimi.messages[0].markdown, "line one\n  indented two");
});

test("Gemini prompt lines are joined as lines (not paragraphs) and keep indentation", () => {
  const conversation = extract(
    `<div class="conversation-container" id="t1"><user-query><div class="query-text">` +
      `<p class="query-text-line"> First line </p><!----><p class="query-text-line"><br></p>` +
      `<p class="query-text-line"> 1. Item </p><p class="query-text-line">    - nested </p>` +
      `</div></user-query></div>`,
    "https://gemini.google.com/app/lines",
  );
  assert.equal(conversation.messages[0].markdown, "First line\n\n1. Item\n   - nested");
});

test("a fence left open in a user message is closed so it cannot swallow later turns", () => {
  const conversation = extract(
    `<main><article data-message-author-role="user"><div class="whitespace-pre-wrap">Config:\n\`\`\`yaml\nretries: 3</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>Looks fine.</p></div></article></main>`,
    "https://chatgpt.com/c/fence",
  );
  assert.equal(conversation.messages[0].markdown, "Config:\n```yaml\nretries: 3\n```");
});

test("ChatGPT's Show more / Show less toggle is not exported", () => {
  const conversation = extract(
    `<main><article data-message-author-role="user"><div class="whitespace-pre-wrap">Long question?</div>` +
      `<label data-testid="collapsible-user-message-toggle"><span>Show more</span><span>Show less</span></label></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>Answer.</p></div></article></main>`,
    "https://chatgpt.com/c/toggle",
  );
  assert.equal(conversation.messages[0].markdown, "Long question?");
});

test("Kimi preview-capable code blocks drop their header toolbar", () => {
  const conversation = extract(
    `<div class="chat-content-item chat-content-item-assistant" data-archer-id="k2"><div class="segment-content-box"><div class="markdown-container"><div class="markdown">` +
      `<div class="markdown-container markdown-code"><div class="sticky-release"><div class="sticky-release-rail"><div class="sticky-release-header"><div class="markdown-header"><div class="title">Markdown</div><div>复制 代码 预览</div></div></div></div></div>` +
      `<div class="markdown-code-content"><div class="syntax-highlighter segment-code-content"><pre><code class="language-markdown"># Title\nbody</code></pre></div></div></div>` +
      `</div></div></div></div>`,
    "https://www.kimi.com/chat/preview",
  );
  assert.equal(conversation.messages[0].markdown, "```markdown\n# Title\nbody\n```");
});

test("a header label naming the code block's language is not exported as text", () => {
  const markdown = renderAssistant(
    `<div class="relative"><div class="text-text-500">bash</div><div><pre><code class="language-bash">echo hi</code></pre></div></div><p>bash is a shell.</p>`,
  );
  assert.equal(markdown, "```bash\necho hi\n```\n\nbash is a shell.");
});

for (const copyLabel of ["Code kopieren", "Copier le code", "复制代码", "コードをコピーする", "Copy code"]) {
  for (const position of ["none", "before", "after"]) {
    test(`code header ignores ${copyLabel} with language ${position} the button`, () => {
      const button = `<button><span>${copyLabel}</span></button>`;
      const header = position === "none" ? button : position === "before" ? `Python ${button}` : `${button} Python`;
      const markdown = renderAssistant(`<pre><div class="sticky">${header}</div><code>print(1)</code></pre>`);
      assert.equal(markdown, `\`\`\`${position === "none" ? "" : "python"}\nprint(1)\n\`\`\``);
    });
  }
}

test("Gemini code decoration ignores controls and keeps its language label", () => {
  const conversation = extract(
    `<div class="conversation-container"><model-response><div class="markdown"><code-block>` +
      `<div class="code-block-decoration"><span role="button">Copier le code</span> Python <a href="#">Télécharger</a>` +
      `<select><option>Code kopieren</option></select></div><pre><code>print(1)</code></pre>` +
      `</code-block></div></model-response></div>`,
    "https://gemini.google.com/app/code",
  );
  assert.equal(conversation.messages[0].markdown, "```python\nprint(1)\n```");
});

test("code headers retain the English fallback, plausibility limit, and next detection strategy", () => {
  assert.equal(
    renderAssistant(`<pre><div class="sticky">Copy code Python Download code</div><code>print(1)</code></pre>`),
    "```python\nprint(1)\n```",
  );
  for (const header of ["<button>复制代码</button>", "This header is too long to name a language"]) {
    assert.equal(
      renderAssistant(`<div><span class="code-language">Ruby</span><pre><div class="sticky">${header}</div><code>puts 1</code></pre></div>`),
      "```ruby\nputs 1\n```",
    );
  }
});

test("flattened math fallback drops zero-width KaTeX struts", () => {
  const conversation = extract(
    `<div class="chat-content-item chat-content-item-assistant" data-archer-id="k3"><div class="segment-content-box"><div class="markdown-container"><div class="markdown"><div class="paragraph"><span class="katex">x\u200Bk\u200B=1</span></div></div></div></div></div>`,
    "https://www.kimi.com/chat/zwsp",
  );
  assert.equal(conversation.messages[0].markdown, "xk=1");
});

test("filenames Chrome would reject are sanitized: format characters, tildes, reserved names", () => {
  const at = new Date("2026-05-18T10:00:00Z");
  const zwj = exporter.createFilename("Dev \u{1F468}\u200D\u{1F4BB} tips\u200B\u200E", "chatgpt", at);
  assert.doesNotMatch(zwj, /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF\u00AD]/u);
  assert.match(zwj, /^chatgpt-Dev-\u{1F468}\u{1F4BB}-tips-20260518T100000Z\.md$/u);

  assert.equal(exporter.createFilename("~draft~", "claude", at, "{title}"), "draft.md");
  assert.equal(exporter.createFilename("con", "claude", at, "{title}"), "con_.md");
  assert.equal(exporter.createFilename("NUL", "claude", at, "{title}.md"), "NUL_.md");

  // Truncation never splits a surrogate pair.
  const long = exporter.createFilename("\u{1F600}".repeat(100), "kimi", at, "{title}");
  assert.equal(Array.from(long.replace(/\.md$/, "")).length, 80);
  assert.doesNotMatch(long, /[\uD800-\uDFFF](?![\uDC00-\uDFFF])/u);
});

test("title cleanup strips only the page's own trailing site suffix", () => {
  const titled = (title) =>
    extract(
      `<main><article data-message-author-role="user"><p>Hi</p></article></main>`,
      "https://chatgpt.com/c/title",
      { title },
    ).title;
  assert.equal(titled("Compare - ChatGPT and Gemini - Claude"), "Compare - ChatGPT and Gemini");
  assert.equal(titled("Orbit notes | Kimi AI 官网"), "Orbit notes");
  assert.equal(titled("Claude vs ChatGPT"), "Claude vs ChatGPT");
});

test("an Include-thinking export that finds no thinking content says so", () => {
  const html = `<main><article data-message-author-role="user"><p>q</p></article><article data-message-author-role="assistant"><div class="markdown"><p>a</p></div></article></main>`;
  const off = extract(html, "https://chatgpt.com/c/think");
  assert.ok(!off.warnings.some((w) => /Include thinking/.test(w)));
  const on = extract(html, "https://chatgpt.com/c/think", { includeThinking: true });
  assert.ok(on.warnings.some((w) => /Include thinking" is on, but no thinking/.test(w)));

  const kimi = extract(
    `<div class="chat-content-item chat-content-item-assistant" data-archer-id="k4"><div class="segment-content-box">` +
      `<div class="toolcall-container thinking-container"><div class="toolcall-content"><div class="markdown-container"><div class="markdown"><div class="paragraph">Reasoning</div></div></div></div></div>` +
      `<div class="markdown-container"><div class="markdown"><div class="paragraph">Answer</div></div></div></div></div>`,
    "https://www.kimi.com/chat/think",
    { includeThinking: true },
  );
  assert.ok(!kimi.warnings.some((w) => /Include thinking/.test(w)), "found thinking must not warn");
});

test("exporting while a reply is still streaming is flagged", () => {
  const conversation = extract(
    `<main><div data-test-render-count="1"><div data-testid="user-message"><p>q</p></div></div>` +
      `<div data-test-render-count="1"><div data-is-streaming="true"><div class="font-claude-response"><div class="standard-markdown"><p>partial</p></div></div></div></div></main>`,
    "https://claude.ai/chat/streaming",
  );
  assert.ok(conversation.warnings.some((w) => /still being generated/.test(w)));
});

test("an image-only response segment is kept", () => {
  const conversation = extract(
    `<main><div data-test-render-count="1"><div data-testid="user-message"><p>Draw it</p></div></div>` +
      `<div data-test-render-count="1"><div data-is-streaming="false"><div class="font-claude-response">` +
      `<div class="standard-markdown"><p>Here it is:</p></div><div class="standard-markdown"><img src="https://example.com/chart.png" alt="chart"></div>` +
      `</div></div></div></main>`,
    "https://claude.ai/chat/image",
  );
  assert.equal(conversation.messages[1].markdown, "Here it is:\n\n![chart](https://example.com/chart.png)");
});

// Cases from the cross-model (Codex) adversarial review of the fixes.

test("a short paragraph that merely starts with the language name is kept", () => {
  const markdown = renderAssistant(`<p>Python 3.12 required</p><pre><code class="language-python">print(1)</code></pre>`);
  assert.equal(markdown, "Python 3.12 required\n\n```python\nprint(1)\n```");
});

test("a literal trailing backslash does not swallow a following hard break", () => {
  const markdown = renderAssistant("<p>a\\<br>b</p>");
  // "a" + escaped "\" + hard break ("\" + newline) + "b"
  assert.equal(markdown, "a\\\\\\\nb");
});

test("verbatim user text: fences inside blockquotes and first-line indentation are preserved", () => {
  const quotedFence = extract(
    `<main><article data-message-author-role="user"><div class="whitespace-pre-wrap">&gt; \`\`\`markdown\n&gt; # Original\n&gt; \`\`\`</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>ok</p></div></article></main>`,
    "https://chatgpt.com/c/quoted-fence",
  );
  assert.equal(quotedFence.messages[0].markdown, "> ```markdown\n> # Original\n> ```");

  const indented = extract(
    `<main><article data-message-author-role="user"><div class="whitespace-pre-wrap">    first\n        second</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>ok</p></div></article></main>`,
    "https://chatgpt.com/c/indented",
  );
  assert.equal(indented.messages[0].markdown, "    first\n        second");

  const unclosedInQuote = extract(
    `<main><article data-message-author-role="user"><div class="whitespace-pre-wrap">&gt; \`\`\`yaml\n&gt; a: 1</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>ok</p></div></article></main>`,
    "https://chatgpt.com/c/unclosed-quote",
  );
  assert.equal(unclosedInQuote.messages[0].markdown, "> ```yaml\n> a: 1\n> ```", "closed inside the same blockquote");
});

test("a quoted fence line inside a top-level user fence is code, not a closer", () => {
  const conversation = extract(
    `<main><article data-message-author-role="user"><div class="whitespace-pre-wrap">\`\`\`markdown\n&gt; \`\`\`\n# literal code\n\`\`\`</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>Next answer.</p></div></article></main>`,
    "https://chatgpt.com/c/quoted-closer",
  );
  assert.equal(conversation.messages[0].markdown, "```markdown\n> ```\n# literal code\n```");
  const markdown = exporter.serializeMarkdown(conversation, { exportedAt: "2026-01-01T00:00:00Z" });
  assert.match(markdown, /### Assistant\n\nNext answer\./, "the following turn stays outside any code block");
});
