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

  // 2026-12 layout: no template padding; the text sits in a <span> after
  // Angular comment anchors, so its leading spaces are the user's indentation.
  const line = (text) => `<p dir="auto" class="query-text-line ng-star-inserted"><!----><!----><span class="ng-star-inserted">${text}</span></p>`;
  const current = extract(
    `<div class="conversation-container" id="t2"><user-query><div class="query-text">` +
      `${line("Repeat:")}${line("    indented *x*")}${line(" one space")}` +
      `</div></user-query></div>`,
    "https://gemini.google.com/app/lines2",
  );
  assert.equal(current.messages[0].markdown, "Repeat:\n    indented *x*\n one space");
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

test("DeepSeek code blocks take the banner's language and drop its Copy/Download buttons (live 2026-12)", () => {
  const banner = (language) =>
    `<div class="md-code-block-banner-wrap"><div class="md-code-block-banner md-code-block-banner-lite"><div class="_121d384">` +
    `<div class="d2a24f03"><span class="d813de27">${language}</span></div><div class="d2a24f03 _246a029"><div class="efa13877">` +
    `<div role="button" class="ds-button" tabindex="0"><div class="ds-button__icon"><svg viewBox="0 0 16 16"><path d="M0 0h16v16z"></path></svg></div>` +
    `<span class="ds-button__content"><span class="code-info-button-text">Copy</span></span></div>` +
    `<div role="button" class="ds-button" tabindex="0"><span class="ds-button__content"><span class="code-info-button-text">Download</span></span></div>` +
    `</div></div></div></div></div>`;
  const conversation = extract(
    `<div class="ds-virtual-list-items"><div data-virtual-list-item-key="1"><div class="ds-message"><div class="ds-markdown ds-assistant-message-main-content">` +
      `<p class="ds-markdown-paragraph">Run:</p>` +
      `<div class="md-code-block md-code-block-dark">${banner("python")}<pre>import torch\nprint(torch.ones(2))</pre></div>` +
      `<div class="md-code-block md-code-block-dark">${banner("bash")}<pre>echo hi</pre></div>` +
      `</div></div></div></div>`,
    "https://chat.deepseek.com/a/chat/s/code",
  );
  assert.equal(
    conversation.messages[0].markdown,
    "Run:\n\n```python\nimport torch\nprint(torch.ones(2))\n```\n\n```bash\necho hi\n```",
  );
});

test("DeepSeek citation links show the source number without the invisible spacer (live 2026-12)", () => {
  const cite = (n, href) =>
    `<span class="_5f9bba8" data-citation-group="1"><a href="${href}" target="_blank" rel="noreferrer" aria-label="${n}">` +
    `<span class="ds-markdown-cite" style="display: inline;"><span style="opacity: 0; margin: 0px 3.5px;">-</span>` +
    `<span style="position: absolute;">${n}</span></span></a></span>`;
  const conversation = extract(
    `<div class="ds-virtual-list-items"><div data-virtual-list-item-key="1"><div class="ds-message"><div class="ds-markdown ds-assistant-message-main-content">` +
      `<p class="ds-markdown-paragraph"><span>Released on 11 November.</span>${cite(50, "https://nodejs.org/en/blog/release/v26.13.1")}${cite(6, "https://endoflife.date/nodejs")}</p>` +
      `</div></div></div></div>`,
    "https://chat.deepseek.com/a/chat/s/cite",
  );
  assert.equal(
    conversation.messages[0].markdown,
    "Released on 11 November.[\\[50\\]](https://nodejs.org/en/blog/release/v26.13.1)[\\[6\\]](https://endoflife.date/nodejs)",
  );
});

test("Kimi's split sticky-header table exports as one table, and citation tags use the site name (live 2026-12)", () => {
  const cols = `<colgroup><col><col></colgroup>`;
  const conversation = extract(
    `<div class="chat-content-item chat-content-item-assistant" data-archer-id="a1"><div class="segment-content-box"><div class="markdown-container"><div class="markdown">` +
      `<div class="table markdown-table" role="table" aria-label="Table">` +
      `<div class="table-header"><table class="header-table has-col-widths" role="presentation">${cols}<thead><tr><th>Area</th><th>Choice</th></tr></thead></table></div>` +
      `<div class="table-container"><table class="body-table has-col-widths" role="presentation">${cols}<tbody>` +
      `<tr><td>Capture</td><td>Minimal editor</td></tr><tr><td>Review</td><td>Prompts</td></tr></tbody></table></div></div>` +
      `<div class="paragraph" dir="auto"><span>Released.</span><div class="pua-ref-renderer pua-ref-renderer--2">` +
      `<a href="https://nodejs.org/en/blog/release/v26.14.0" target="_blank" class="pua-ref-cite-tag pua-ref-cite-tag--text" data-site-name="Node.js"></a></div></div>` +
      `</div></div></div></div>`,
    "https://www.kimi.com/chat/table",
  );
  assert.equal(
    conversation.messages[0].markdown,
    "| Area | Choice |\n| --- | --- |\n| Capture | Minimal editor |\n| Review | Prompts |\n\nReleased. [Node.js](https://nodejs.org/en/blog/release/v26.14.0)",
  );
});

test("an image uploaded with a Kimi prompt is marked by name, without its signed link (live 2026-12)", () => {
  const conversation = extract(
    `<div class="chat-content-item chat-content-item-user" data-archer-id="u1"><div class="segment segment-user"><div class="segment-container">` +
      `<div class="attachment-list"><div class="attachment-list-image single"><div class="image-thumbnail large success"><span class="image-wrapper image-detail">` +
      `<img class="image-main is-cover" alt="" src="https://www.kimi.com/apiv2-files/sign-obj/kimi-fs%2Ffiles%2Fblob%2Fabc?filename=chart.png&amp;sig=SECRET&amp;t=t"></span></div></div></div>` +
      `<div class="segment-content"><div class="segment-content-box"><div class="user-content"><span class="user-content__text">Describe this image.</span></div></div>` +
      `<div class="segment-user-action-row"><div class="segment-user-actions"><div class="simple-button size-small"><span>Edit</span></div></div></div>` +
      `</div></div></div></div>` +
      `<div class="chat-content-item chat-content-item-assistant" data-archer-id="a1"><div class="segment-content-box"><div class="markdown-container"><div class="markdown"><p>A chart.</p></div></div></div></div>`,
    "https://www.kimi.com/chat/upload",
  );
  assert.deepEqual(
    conversation.messages.map((m) => `${m.role}:${m.markdown}`),
    ["User:[image: chart.png]\n\nDescribe this image.", "Assistant:A chart."],
  );
  assert.doesNotMatch(JSON.stringify(conversation.messages), /SECRET|sign-obj/);
});

test("review 2026-12: inline citation spacing, Gemini edge padding, and headers inside a ChatGPT writing card", () => {
  const kimi = extract(
    `<div class="chat-content-item chat-content-item-assistant" data-archer-id="a1"><div class="segment-content-box"><div class="markdown-container"><div class="markdown">` +
      `<div class="paragraph"><span>See</span><div class="pua-ref-renderer"><a href="https://example.com" class="pua-ref-cite-tag" data-site-name="First"></a></div> <span>next.</span></div>` +
      `<div class="paragraph"><span>Ends </span><div class="pua-ref-renderer"><a href="https://e.com/2" class="pua-ref-cite-tag" data-site-name="Second"></a></div><span>1. item</span></div>` +
      `</div></div></div></div>`,
    "https://www.kimi.com/chat/cite",
  );
  assert.equal(kimi.messages[0].markdown, "See [First](https://example.com) next.\n\nEnds [Second](https://e.com/2)1. item");

  const gemini = extract(
    `<div class="conversation-container" id="t"><user-query><div class="query-text"><p class="query-text-line"> <!----><span>    x</span></p></div></user-query></div>`,
    "https://gemini.google.com/app/pad",
  );
  assert.equal(gemini.messages[0].markdown, "    x");

  const card = renderAssistant(
    `<div data-oai-writing-block-surface=""><div class="relative"><header><button>Title</button></header>` +
      `<div class="ProseMirror"><article><header><h2>Abstract</h2></header><p>Text</p></article></div></div></div>`,
  );
  assert.equal(card, "#### Abstract\n\nText");
});

test("with Include thinking on, reasoning is one quote headed Thinking, apart from the answer (2026-12)", () => {
  const html =
    `<div class="ds-virtual-list-items"><div data-virtual-list-item-key="1"><div class="ds-message">` +
    `<div class="ds-think-content"><div class="ds-markdown"><p class="ds-markdown-paragraph">First step.</p></div></div>` +
    `<div class="search-results"><span>Found 3 web pages</span></div>` +
    `<div class="ds-think-content"><div class="ds-markdown"><p class="ds-markdown-paragraph">Second step.</p></div></div>` +
    `<div class="ds-markdown ds-assistant-message-main-content"><blockquote><p>A quote in the answer.</p></blockquote><p><strong>Thinking</strong></p><p>Answer.</p></div>` +
    `</div></div></div>`;
  const off = extract(html, "https://chat.deepseek.com/a/chat/s/label");
  assert.equal(off.messages[0].markdown, "> A quote in the answer.\n\n**Thinking**\n\nAnswer.");
  const on = extract(html, "https://chat.deepseek.com/a/chat/s/label", { includeThinking: true });
  assert.equal(
    on.messages[0].markdown,
    "> **Thinking**\n>\n> First step.\n>\n> Second step.\n\n> A quote in the answer.\n\n**Thinking**\n\nAnswer.",
  );
});

test("display TeX lines that would open a Markdown block are indented, never rewritten (capture audit 2026-12)", () => {
  const display = (tex) => renderAssistant(`<p>Then</p><span class="katex-display"><span class="katex"><math><semantics><mrow></mrow><annotation encoding="application/x-tex">${tex}</annotation></semantics></math></span></span>`);
  // A setext underline, a quote, list markers: four spaces keep them inside the paragraph.
  assert.equal(display("\\ell\n=\nm-z_p."), "Then\n\n$$\n\\ell\n    =\nm-z_p.\n$$");
  assert.equal(display("\\begin{cases} % split by sign\n&gt; 0 &amp; x\\\\\n- 1 &amp; y\n\\end{cases}"),
    "Then\n\n$$\n\\begin{cases} % split by sign\n    > 0 & x\\\\\n    - 1 & y\n\\end{cases}\n$$");
  // The first line too, and the characters themselves never change.
  assert.equal(display("&gt; 0"), "Then\n\n$$\n    > 0\n$$");
  assert.equal(display("\\text{a % b\n- followed by a space}"), "Then\n\n$$\n\\text{a % b\n    - followed by a space}\n$$");
  // Ordinary lines are untouched.
  assert.equal(display("a &amp;= b\\\\\n&amp;= c"), "Then\n\n$$\na &= b\\\\\n&= c\n$$");
});

test("flattened math keeps \\not as a readable symbol, and private-use glyphs leave prose (capture audit 2026-12)", () => {
  const kimi = extract(
    `<div class="chat-content-item chat-content-item-assistant" data-archer-id="a1"><div class="segment-content-box"><div class="markdown-container"><div class="markdown">` +
      `<div class="paragraph">Case <span class="katex-wrapper"><span class="katex"><span class="katex-html" aria-hidden="true">i<span class="rlap"><span class="mrel">\uE020</span></span><span class="mrel">=</span>k</span></span></span>.</div>` +
      `</div></div></div></div>`,
    "https://www.kimi.com/chat/neq",
  );
  assert.equal(kimi.messages[0].markdown, "Case i≠k.");
  const gemini = extract(
    `<div class="conversation-container" id="c1"><model-response><message-content><div class="markdown">` +
      `<p>Latest \uE001LTS\uE801 release, see <a href="https://nodejs.org/en/blog/release">Node.js Releases Blog\uE002</a>.</p>` +
      `</div></message-content></model-response></div>`,
    "https://gemini.google.com/app/pua",
  );
  assert.equal(gemini.messages[0].markdown, "Latest LTS release, see [Node.js Releases Blog](https://nodejs.org/en/blog/release).");
  // A terminal-font glyph a reply means (Powerline's branch, U+E0A0) stays, on Gemini and elsewhere.
  const branch = "";
  assert.equal(renderAssistant(`<p>The branch is ${branch} on this prompt.</p>`), `The branch is ${branch} on this prompt.`);
  const geminiGlyph = extract(
    `<div class="conversation-container" id="c2"><model-response><message-content><div class="markdown"><p>Shown as ${branch}.</p></div></message-content></model-response></div>`,
    "https://gemini.google.com/app/glyph",
  );
  assert.equal(geminiGlyph.messages[0].markdown, `Shown as ${branch}.`);
});

test("Gemini prompt lines that its editor turned into a list stay single lines (capture audit 2026-12)", () => {
  const line = (text) => `<p class="query-text-line"><span>${text}</span></p>`;
  const conversation = extract(
    `<div class="conversation-container" id="t"><user-query><div class="query-text">` +
      `${line("Note:")}<ol class="query-numbered-list"><li class="query-numbered-item"><span>not a list item</span></li></ol>${line("```python")}` +
      `</div></user-query></div>`,
    "https://gemini.google.com/app/list",
  );
  assert.equal(conversation.messages[0].markdown, "Note:\n1. not a list item\n```python\n```");
});

test("a URL typed in a prompt stays bare; a described link in a reply keeps its syntax (capture audit 2026-12)", () => {
  const conversation = extract(
    `<main><article data-message-author-role="user"><div class="whitespace-pre-wrap">a link to <a href="https://example.com">https://example.com</a>, thanks</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown prose"><p>See <a href="https://example.com">the hub</a> or <a href="https://example.com">https://example.com</a>.</p></div></article></main>`,
    "https://chatgpt.com/c/url",
  );
  assert.equal(conversation.messages[0].markdown, "a link to https://example.com, thanks");
  assert.equal(conversation.messages[1].markdown, "See [the hub](https://example.com) or [https://example.com](https://example.com).");
});

test("ChatGPT's suggested follow-up chips and their hidden sizing copy are not exported (live 2026-12)", () => {
  const chips = (extra) =>
    `<div class="flex min-w-0 flex-col items-start sm:flex-row">` +
    `<button class="relative flex group/suggested-followup"><span>Add installation guidance</span></button>` +
    `<button class="relative flex group/suggested-followup"><span>Clarify compatibility</span></button>${extra}</div>`;
  const markdown = renderAssistant(
    `<p>Thank you.</p><div class="relative mb-4 min-w-0"><div class="relative min-w-0 px-3">` +
      chips("") +
      `<div aria-hidden="true" class="pointer-events-none invisible absolute start-0 top-0 w-max">${chips("<button class=\"group/suggested-followup\">Make issues actionable</button>")}</div>` +
      `</div></div>`,
  );
  assert.equal(markdown, "Thank you.");
});

test("Kimi split tables: header rows outside <thead> are kept, and a body's own header is not doubled", () => {
  const table = (headerTable, bodyTable) =>
    `<div class="chat-content-item chat-content-item-assistant" data-archer-id="a1"><div class="segment-content-box"><div class="markdown-container"><div class="markdown">` +
    `<div class="table markdown-table" role="table"><div class="table-header">${headerTable}</div><div class="table-container">${bodyTable}</div></div>` +
    `</div></div></div></div>`;
  const plainHeader = extract(
    table(`<table class="header-table"><tbody><tr><th>A</th><th>B</th></tr></tbody></table>`,
      `<table class="body-table"><tbody><tr><td>1</td><td>2</td></tr></tbody></table>`),
    "https://www.kimi.com/chat/t1",
  );
  assert.equal(plainHeader.messages[0].markdown, "| A | B |\n| --- | --- |\n| 1 | 2 |");
  const repeated = extract(
    table(`<table class="header-table"><thead><tr><th>A</th><th>B</th></tr></thead></table>`,
      `<table class="body-table"><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>`),
    "https://www.kimi.com/chat/t2",
  );
  assert.equal(repeated.messages[0].markdown, "| A | B |\n| --- | --- |\n| 1 | 2 |");
});

test("several files uploaded with a Kimi prompt are each marked in page order (live 2026-12)", () => {
  const fileCard = (name, ext) =>
    `<div class="file-card-container normal success"><img class="file-card-icon" src="data:image/svg+xml,%3csvg%3e%3c/svg%3e">` +
    `<div class="file-card-info"><p class="file-card-info-name">${name}</p><div class="file-card-info-status"><div class="file-card-info-detail">` +
    `<span class="file-ext">${ext}</span><span class="file-size">175 Bytes</span></div></div></div></div>`;
  const conversation = extract(
    `<div class="chat-content-item chat-content-item-user" data-archer-id="u1"><div class="segment segment-user"><div class="segment-container">` +
      `<div class="attachment-list"><div class="attachment-list-image single"><div class="image-thumbnail large success"><span class="image-wrapper image-detail">` +
      `<img class="image-main is-cover" alt="" src="https://www.kimi.com/apiv2-files/sign-obj/x?filename=plot.png&amp;sig=SECRET"></span></div></div>` +
      `<div class="attachment-list-file">${fileCard("notes", "PDF")}${fileCard("slides", "PPTX")}${fileCard("results.v2", "PDF")}${fileCard("results.v2", "CSV")}${fileCard("plain.txt", "TXT")}</div></div>` +
      `<div class="segment-content"><div class="segment-content-box"><div class="user-content"><span class="user-content__text">Summarize.</span></div></div></div>` +
      `</div></div></div>`,
    "https://www.kimi.com/chat/files",
  );
  assert.equal(
    conversation.messages[0].markdown,
    "[image: plot.png]\n\n[Attachment: notes.pdf]\n\n[Attachment: slides.pptx]\n\n[Attachment: results.v2.pdf]\n\n[Attachment: results.v2.csv]\n\n[Attachment: plain.txt]\n\nSummarize.",
  );
});

test("a file uploaded with a Gemini prompt is marked in the user message (live 2026-12)", () => {
  const preview = (inner) =>
    `<user-query-file-preview class="query-file-preview"><div>${inner}</div></user-query-file-preview>`;
  const conversation = extract(
    `<div class="conversation-container" id="c1"><user-query><span class="user-query-container"><user-query-content><div class="user-query-container">` +
      `<div class="file-preview-container"><user-query-file-carousel><div class="scrollable-area"><div>` +
      preview(`<button aria-label="以灯箱形式显示上传的图片" class="preview-image-button"><img data-test-id="uploaded-img" alt="所上传图片的预览图" class="preview-image" src="blob:https://gemini.google.com/x"></button>`) +
      preview(`<button class="file-preview-button"><span data-test-id="file-name" title="notes.pdf">notes</span><span class="file-type-lr">PDF</span></button>`) +
      // No title: the name and the shown type are joined.
      preview(`<button class="file-preview-button"><span data-test-id="file-name">slides</span><span class="file-type-lr">PPTX</span></button>`) +
      // The card as Gemini renders it (live 2026-12): the button carries the full name.
      preview(`<div class="new-file-preview-container clickable" data-test-id="uploaded-file"><button class="new-file-preview-file" aria-label="orbit-notes-spec.txt">` +
        `<div class="extension-label" data-test-id="extension-label">TXT</div><div class="filename-label" data-test-id="filename-label">orbit-notes-spec</div></button></div>`) +
      `</div></div></user-query-file-carousel></div>` +
      `<div class="query-text" dir="ltr"><h5 class="cdk-visually-hidden">你说 Describe this image.</h5><p class="query-text-line">Describe this image.</p></div>` +
      `</div></user-query-content></span></user-query>` +
      `<model-response><message-content><div class="markdown"><p>A letter M.</p></div></message-content></model-response></div>`,
    "https://gemini.google.com/app/files",
  );
  assert.deepEqual(
    conversation.messages.map((m) => `${m.role}:${m.markdown}`),
    ["User:[image]\n\n[Attachment: notes.pdf]\n\n[Attachment: slides.pptx]\n\n[Attachment: orbit-notes-spec.txt]\n\nDescribe this image.", "Assistant:A letter M."],
  );
});

test("Gemini display equations (div.math-block) export as display math (live 2026-12)", () => {
  const conversation = extract(
    `<div class="conversation-container" id="c1"><user-query><div class="query-text"><p class="query-text-line">q</p></div></user-query>` +
      `<model-response><message-content><div class="markdown">` +
      `<p>Inline <span class="math-inline" data-math="x_k">x</span> and:</p>` +
      `<div class="math-block" data-math="\\begin{aligned} a &amp;= b \\\\ &amp;= c \\end{aligned}"><span class="katex-display"><span class="katex">a=b=c</span></span></div>` +
      `</div></message-content></model-response></div>`,
    "https://gemini.google.com/app/display",
  );
  assert.equal(
    conversation.messages[1].markdown,
    "Inline $x_k$ and:\n\n$$\n\\begin{aligned} a &= b \\\\ &= c \\end{aligned}\n$$",
  );
});

test("a ChatGPT writing block exports its content without the title header (live 2026-12)", () => {
  const markdown = renderAssistant(
    `<div class="group/writing-block-surface relative" data-oai-writing-block-surface="" data-writing-block-variant="document" data-testid="chatgpt-writing-block">` +
      `<div class="relative z-[1]"><header class="flex min-w-0 select-none items-center"><div class="ms-2 flex"><button class="no-drag cursor-interaction">` +
      `<span class="flex min-w-0 items-center" aria-hidden="true"><span class="min-w-0 truncate"><span class="text-tertiary">Orbit Notes — Overview</span></span></span></button></div></header>` +
      `<div class="mUPWP6aL"><div class="ProseMirror"><h2><span>Orbit Notes — Overview</span></h2><p>Body text.</p></div></div></div></div>`,
  );
  assert.equal(markdown, "#### Orbit Notes — Overview\n\nBody text.");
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

test("a ChatGPT turn still in progress (2026-10 layout, live 2026-12) is flagged as streaming", () => {
  const page = (state) =>
    `<main><div data-turn-key="t1"><div class="group flex flex-col" data-talvt-turn-state="${state}">` +
    `<div data-message-author-role="user"><div class="whitespace-pre-wrap">q</div></div>` +
    `<div data-message-author-role="assistant"><div class="markdown prose"><p>partial</p></div></div>` +
    `</div></div></main>`;
  const streaming = extract(page("in_progress"), "https://chatgpt.com/c/streaming");
  assert.ok(streaming.warnings.some((w) => /still being generated/.test(w)), streaming.warnings.join("\n"));
  const done = extract(page("complete"), "https://chatgpt.com/c/streaming");
  assert.ok(!done.warnings.some((w) => /still being generated/.test(w)));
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

test("Kimi's 2026-12 layout keeps the answer when the thinking panel is expanded (review 2026-12 recheck)", () => {
  // The answer sits under .toolcall-rollup__tail-in, not directly under
  // .segment-content-box; an expanded panel adds a .markdown of its own.
  const html = (reasoning) =>
    `<div class="chat-content-item chat-content-item-user" data-archer-id="u1"><div class="user-content">q</div></div>` +
    `<div class="chat-content-item chat-content-item-assistant" data-archer-id="a1"><div class="segment segment-assistant"><div class="segment-container"><div class="segment-content"><div class="segment-content-box">` +
    `<div class="toolcall-rollup"><div class="toolcall-rollup__part toolcall-rollup__flat"><div class="toolcall-flow is-open"><div class="toolcall-flow__body"><div class="toolcall-flow__item">` +
    `<div class="toolcall-container thinking-container block-container"><div class="process-resize-host toolcall-content">${reasoning}</div></div>` +
    `</div></div></div></div>` +
    `<div class="toolcall-rollup__tail is-open toolcall-rollup__part"><div class="toolcall-rollup__tail-in"><div class="markdown-container"><div class="markdown">` +
    `<div class="paragraph">The answer.</div></div></div></div></div></div>` +
    `</div></div></div></div></div>`;
  const expanded = `<div class="markdown-container toolcall-content-text"><div class="markdown"><div class="paragraph">Reasoning step.</div></div></div>`;
  const url = "https://www.kimi.ai/chat/expanded";

  assert.equal(extract(html(""), url).messages[1].markdown, "The answer.", "collapsed panel");
  assert.equal(extract(html(expanded), url).messages[1].markdown, "The answer.", "expanded panel, thinking off");
  assert.equal(
    extract(html(expanded), url, { includeThinking: true }).messages[1].markdown,
    "> **Thinking**\n>\n> Reasoning step.\n\nThe answer.",
    "expanded panel, thinking on",
  );
});

test("ChatGPT's file card is one generated-file line and a source chip drops its +N count (live 2026-12)", () => {
  const markdown = renderAssistant(
    `<p>Here it is.</p><div id="_r_m3_"><span><button aria-label="Open preview of NeurIPS_Schedule.md" type="button"></button><span><svg></svg><span><span title="NeurIPS_Schedule.md">NeurIPS_Schedule.md</span><span><span>Document</span><span data-markdown-copy="exclude">Open file</span></span></span><span><span><button type="button" aria-label="Download file"><svg></svg></button></span></span></span></span></div>` +
      `<p>See <a data-testid="chatgpt-citation" href="https://nips.cc/Conferences/2026/Dates"><span><span><span><img src="https://t0.gstatic.com/fav.png" alt=""></span><span>nips.cc</span></span><span>+1</span></span></a>.</p>`,
  );
  assert.equal(markdown, "Here it is.\n\n[Generated file: NeurIPS_Schedule.md]\n\nSee [nips.cc](https://nips.cc/Conferences/2026/Dates).");
});

test("a display equation inside a paragraph keeps its protective indentation (review 2026-12 recheck)", () => {
  const span = (tex) => `<span class="katex-display"><span class="katex"><math><semantics><mrow></mrow><annotation encoding="application/x-tex">${tex}</annotation></semantics></math></span></span>`;
  assert.equal(
    renderAssistant(`<p>Then ${span("f(x)\n=\nx")} holds.</p>`),
    "Then\n$$\nf(x)\n    =\nx\n$$\n\nholds.",
  );
  // In a list item the indentation adds to the item's own.
  assert.match(renderAssistant(`<ol><li><p>Step ${span("&gt; 0")}</p></li></ol>`), /^1\. Step\n {3}\$\$\n {7}> 0\n {3}\$\$/);
  // Code keeps any such character as it is.
  assert.equal(renderAssistant(`<pre><code>a\u0005b</code></pre>`), "```\na\u0005b\n```");
});

test("a thinking panel nested in a list item or a quote gets a visible label (review 2026-12 recheck)", () => {
  const markdown = exporter.extractConversation(
    new JSDOM(
      `<main><article data-message-author-role="user"><p>q</p></article><article data-message-author-role="assistant"><div class="markdown prose">` +
        `<ol><li><div data-testid="thinking"><p>Reasoning in a list.</p></div><p>Item.</p></li></ol>` +
        `<blockquote><div data-testid="thinking"><p>Reasoning in a quote.</p></div></blockquote><p>Answer.</p>` +
        `</div></article></main>`,
      { url: "https://chatgpt.com/c/nested-thinking" },
    ).window.document,
    { url: "https://chatgpt.com/c/nested-thinking", includeThinking: true },
  ).messages[1].markdown;
  assert.doesNotMatch(markdown, /\u0004/);
  assert.match(markdown, /^1\. > \*\*Thinking\*\*\n/);
  assert.match(markdown, /> > \*\*Thinking\*\*\n/);
  assert.match(markdown, /\n\nAnswer\.$/);
});
