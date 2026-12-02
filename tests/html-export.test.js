// The HTML export (step 2 of the visualization work, 2026-12): extraction with
// target "html", then src/html-export.js with the vendored libraries.
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const exporter = require("../src/exporter-core.js");
const htmlExport = require("../src/html-export.js");
const { JSDOM } = require("./dom-helpers.js");
const { libraries } = require("./html-helpers.js");

const EXPORTED_AT = "2026-12-02T00:00:00.000Z";
const TOKEN_RE = /cmx[a-z0-9]+t(?:\d+|b|h|[sedpq][oc])x/;

const annotation = (tex, display = false) => {
  const inner = `<span class="katex"><span class="katex-mathml"><math><semantics><mrow></mrow><annotation encoding="application/x-tex">${tex}</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">x</span></span>`;
  return display ? `<span class="katex-display">${inner}</span>` : inner;
};

function render(html, url = "https://chatgpt.com/c/html", options = {}) {
  const dom = new JSDOM(html, { url });
  const conversation = exporter.extractConversation(dom.window.document, { url, target: "html", ...options });
  const result = htmlExport.serializeHtml(conversation, { exportedAt: EXPORTED_AT, ...libraries() });
  return { ...result, conversation, page: new JSDOM(result.html).window.document };
}

const chatgpt = (user, assistant) =>
  `<title>T</title><main><article data-message-author-role="user"><div class="whitespace-pre-wrap">${user}</div></article>` +
  `<article data-message-author-role="assistant"><div class="markdown prose">${assistant}</div></article></main>`;

test("the page is self-contained and can run no script", () => {
  const { html, page } = render(chatgpt("q", "<p>a</p>"));
  assert.match(html, /^<!doctype html>\n/);
  const csp = page.querySelector("meta[http-equiv='Content-Security-Policy']").getAttribute("content");
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /script-src/);
  assert.equal(page.querySelectorAll("script, link, iframe, object, embed").length, 0);
  assert.doesNotMatch(html, /\son[a-z]+=/i, "no event handler attributes");
  assert.match(html, /font-family: 'Temml';[\s\S]*src: url\(data:font\/woff2;base64,/, "Temml's font is inlined");
});

test("formulas become MathML: inline, display on its own and display inside a paragraph", () => {
  const { page, warnings } = render(chatgpt(
    "q",
    `<p>Let ${annotation("x\\in\\mathbb{R}^d")} hold.</p>${annotation("\\mathcal{L}=-\\log Z", true)}` +
      `<p>Then ${annotation("a\n=\nb", true)} follows.</p>`,
  ));
  const reply = page.querySelector(".message-assistant .reply");
  const maths = [...reply.querySelectorAll("math")];
  assert.equal(maths.length, 3);
  assert.equal(maths[0].getAttribute("display"), null);
  assert.match(maths[0].textContent, /ℝ/, "\\mathbb becomes a double-struck letter, which browsers draw");
  assert.equal(maths[0].querySelector("annotation").textContent, "x\\in\\mathbb{R}^d", "the TeX source is kept");
  assert.equal(maths[1].getAttribute("display"), "block");
  assert.equal(maths[1].parentElement.localName, "div");
  assert.equal(maths[1].parentElement.className, "math-display");
  assert.equal(maths[2].getAttribute("display"), "block");
  assert.equal(maths[2].closest("p").textContent.replace(/\s+/g, " ").includes("Then"), true, "a display inside a paragraph stays there");
  assert.equal(maths[2].parentElement.className, "math-display");
  assert.deepEqual(warnings, []);
});

test("a formula Temml cannot read is shown as its TeX source, with a warning", () => {
  const { page, warnings } = render(chatgpt("q", `<p>Bad ${annotation("\\frac{a}{")} here.</p>`));
  const source = page.querySelector(".reply code.tex-source");
  assert.equal(source.textContent, "$\\frac{a}{$");
  assert.ok(warnings.some((warning) => /1 formula could not be converted to MathML/.test(warning)));
  assert.equal(page.querySelector("#export-warnings li:last-child").textContent, warnings[warnings.length - 1]);
});

test("page text stays text: markup, scripts and unsafe links in replies, prompts and titles", () => {
  const { html, page } = render(
    `<title>&lt;img src=x onerror=alert(1)&gt;</title><main>` +
      `<article data-message-author-role="user"><div class="whitespace-pre-wrap">&lt;script&gt;alert(1)&lt;/script&gt; and **bold** see https://example.com/a?b=1&amp;c=2.</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown prose"><p>&lt;script&gt;alert(2)&lt;/script&gt; <a href="javascript:alert(3)">click</a> <a href="https://example.com/ok">ok</a></p></div></article></main>`,
  );
  assert.equal(page.querySelectorAll("script, [onerror]").length, 0);
  assert.equal(page.title, "<img src=x onerror=alert(1)>");
  const prompt = page.querySelector(".prompt");
  assert.match(prompt.textContent, /^<script>alert\(1\)<\/script> and \*\*bold\*\* see https:\/\/example\.com\/a\?b=1&c=2\.$/);
  const promptLink = prompt.querySelector("a");
  assert.equal(promptLink.getAttribute("href"), "https://example.com/a?b=1&c=2", "the full stop is not part of the address");
  const reply = page.querySelector(".reply");
  assert.match(reply.textContent, /<script>alert\(2\)<\/script>/);
  assert.deepEqual([...reply.querySelectorAll("a")].map((a) => a.getAttribute("href")), ["https://example.com/ok"]);
  assert.equal(reply.querySelector("a").getAttribute("rel"), "noopener noreferrer");
  assert.doesNotMatch(html, /javascript:alert\(3\)"/);
});

test("a prompt is verbatim text with its images, and the contents list quotes it", () => {
  const { page } = render(
    `<title>T</title><main>` +
      `<article data-message-author-role="user"><div class="whitespace-pre-wrap">First line\n  indented *not emphasis*</div><img src="https://example.com/shot.png" alt="shot"></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>A1</p></div></article>` +
      `<article data-message-author-role="user"><div class="whitespace-pre-wrap">Second question</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>A2</p></div></article></main>`,
  );
  const prompt = page.querySelector(".prompt");
  assert.match(prompt.textContent, /^First line\n {2}indented \*not emphasis\*/);
  assert.equal(prompt.querySelector("img").getAttribute("src"), "https://example.com/shot.png");
  assert.equal(prompt.querySelector("img").getAttribute("alt"), "shot");
  const contents = [...page.querySelectorAll(".contents li a")];
  assert.deepEqual(contents.map((a) => [a.getAttribute("href"), a.textContent]), [["#round-1", "First line"], ["#round-2", "Second question"]]);
  assert.deepEqual([...page.querySelectorAll("section.round")].map((section) => section.id), ["round-1", "round-2"]);
});

test("reasoning is a collapsible Thinking section, also when nested in a list", () => {
  const { page } = render(
    chatgpt(
      "q",
      `<div data-testid="thinking"><p>Reason ${annotation("a+b")}.</p></div><p>Answer.</p>` +
        `<ol><li><div data-testid="thinking"><p>Nested reasoning.</p></div><p>Item.</p></li></ol>`,
    ),
    "https://chatgpt.com/c/thinking",
    { includeThinking: true },
  );
  const sections = [...page.querySelectorAll("details.thinking")];
  assert.equal(sections.length, 2);
  assert.equal(sections[0].querySelector("summary").textContent, "Thinking");
  assert.equal(sections[0].hasAttribute("open"), false, "collapsed by default");
  assert.match(sections[0].querySelector(".thinking-body").textContent, /Reason/);
  assert.ok(sections[0].querySelector(".thinking-body math"), "math inside reasoning is MathML too");
  assert.equal(sections[1].closest("li") !== null, true);
  assert.equal(page.querySelector(".reply > p").textContent, "Answer.", "the answer is outside the section");
  assert.doesNotMatch(page.body.innerHTML, TOKEN_RE);
});

test("tables, code blocks and visuals", () => {
  const { page, warnings } = render(chatgpt(
    "q",
    `<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td><p>one</p><p>two</p></td><td>${annotation("x|y")}</td></tr></tbody></table>` +
      `<pre><code class="language-python">if a &lt; b:\n    print("&lt;b&gt;")</code></pre>` +
      `<svg role="img" aria-label="Growth chart"><text>Year</text><text>Value</text><rect></rect><rect></rect><rect></rect><rect></rect><rect></rect></svg>`,
  ));
  const cell = page.querySelector(".table-wrap table tbody td");
  assert.equal(cell.innerHTML, "one<br>two");
  assert.ok(page.querySelector(".table-wrap table tbody td + td math"));
  const code = page.querySelector(".code-block");
  assert.equal(code.querySelector(".code-language").textContent, "python");
  assert.equal(code.querySelector("pre code.language-python").textContent, 'if a < b:\n    print("<b>")\n');
  const visual = page.querySelector(".visual[role='figure']");
  assert.equal(visual.querySelector(".visual-title").textContent, "Growth chart");
  assert.match(visual.querySelector(".visual-note").textContent, /Not captured/);
  assert.ok(warnings.some((warning) => /^1 inline visual .* is shown as a labelled box without a picture/.test(warning)));
});

test("inline formatting is real HTML: sup/sub, and bold that CommonMark would mispair (review 2026-12)", () => {
  const { page } = render(chatgpt(
    "q",
    `<p>H<sub>2</sub>O and x<sup>2</sup>, note<sup><a href="https://example.com/n">1</a></sup>.</p>` +
      `<p>这是<strong>“重点”</strong>内容，还有<strong>（说明）</strong>和<strong>《标题》</strong>。</p>` +
      `<p>foo<strong>(bar)</strong>baz and <em>it</em> and <del>old</del>.</p>`,
  ));
  const [first, second, third] = page.querySelectorAll(".reply > p");
  assert.equal(first.innerHTML.replace(/ rel="[^"]*" target="_blank"/, ""), 'H<sub>2</sub>O and x<sup>2</sup>, note<sup><a href="https://example.com/n">1</a></sup>.');
  assert.deepEqual([...second.querySelectorAll("strong")].map((s) => s.textContent), ["“重点”", "（说明）", "《标题》"]);
  assert.doesNotMatch(second.textContent, /\*\*/);
  assert.equal(third.innerHTML, "foo<strong>(bar)</strong>baz and <em>it</em> and <del>old</del>.");
});

test("an inline visual in emphasis or after text stays inline, and a block one in a tight list keeps its box (review 2026-12)", () => {
  const chart = `<svg role="img" aria-label="Chart"><text>A</text><text>B</text><rect></rect><rect></rect><rect></rect><rect></rect><rect></rect></svg>`;
  const { page } = render(chatgpt(
    "q",
    `<p><em>${chart}</em></p><p>See ${chart}.</p><ul><li><iframe title="Demo" width="400" height="300"></iframe></li><li>Next</li></ul>`,
  ));
  const reply = page.querySelector(".reply");
  assert.equal(reply.querySelectorAll("ul").length, 1, "emphasis around a visual does not become a list");
  assert.ok(reply.querySelector("p > em .visual-inline, p > em .visual"));
  assert.match(reply.querySelectorAll(":scope > p")[1].textContent, /^See Chart(chart)?\.$|^See .+\.$/);
  assert.doesNotMatch(reply.innerHTML, /\s\./, "no space before the full stop");
  const boxed = reply.querySelector("li .visual[role='figure']");
  assert.equal(boxed.querySelector(".visual-title").textContent, "Demo");
  assert.match(boxed.querySelector(".visual-note").textContent, /Not captured/);
});

test("only web, mail and in-page links are links; other schemes stay text (review 2026-12)", () => {
  const { page } = render(chatgpt(
    "q",
    `<p><a href="ms-msdt:id%20x">diag</a> <a href="chrome://settings">settings</a> <a href="mailto:a@example.com">mail</a> <a href="#sec">here</a> <a href="https://example.com/x">web</a></p>`,
  ));
  const links = [...page.querySelectorAll(".reply a[href]")];
  assert.deepEqual(links.map((a) => a.getAttribute("href")), ["mailto:a@example.com", "https://example.com/x"]);
  assert.equal(links[1].getAttribute("target"), "_blank");
  // A place in the original page does not exist in the export: its text stays, unlinked.
  const inPage = [...page.querySelectorAll(".reply a:not([href])")].map((a) => a.textContent);
  assert.deepEqual(inPage, ["here"]);
  assert.match(page.querySelector(".reply").textContent, /\[diag\]\(ms-msdt:id%20x\)/);
});

test("\\eqref and \\ref show their label; every occurrence of a formula that fails is counted (review 2026-12)", () => {
  const { page, warnings } = render(chatgpt(
    "q",
    `<p>By ${annotation("x + \\eqref{eq:main}")} and ${annotation("\\ref{sec2}")}.</p>` +
      `<p>${annotation("\\frac{a}{")} then ${annotation("\\frac{a}{")}.</p>`,
  ));
  const maths = [...page.querySelectorAll(".reply math")];
  assert.match(maths[0].textContent, /\(eq:main\)/);
  assert.match(maths[1].textContent, /sec2/);
  assert.equal(page.querySelectorAll(".reply code.tex-source").length, 2);
  assert.ok(warnings.some((warning) => /^2 formulas could not be converted/.test(warning)), warnings.join("\n"));
});

test("an address in a prompt ends at CJK text, punctuation or a backtick (review 2026-12)", () => {
  const { page } = render(chatgpt("见https://example.com/a，然后看`https://example.com/b`和 https:// 。", "<p>a</p>"));
  assert.deepEqual([...page.querySelectorAll(".prompt a")].map((a) => a.getAttribute("href")), ["https://example.com/a", "https://example.com/b"]);
  assert.match(page.querySelector(".prompt").textContent, /^见https:\/\/example\.com\/a，然后看`https:\/\/example\.com\/b`和 https:\/\/ 。$/);
});

test("an image title ending in a backslash keeps the image (review 2026-12)", () => {
  const url = "https://chatgpt.com/c/title";
  const html = chatgpt("q", `<p><img src="https://example.com/i.png" alt="pic" title="C:\\dir\\"></p>`);
  const markdown = exporter.extractConversation(new JSDOM(html, { url }).window.document, { url }).messages[1].markdown;
  // Only the backslash that would escape the closing quote is doubled.
  assert.equal(markdown, '![pic](https://example.com/i.png "C:\\dir\\\\")');
  const { page } = render(html, url);
  assert.equal(page.querySelector(".reply img").getAttribute("title"), "C:\\dir\\");
});

test("a prompt is shown exactly as typed: headings, open fences and blank lines (review 2026-12)", () => {
  const typed = "# Title\n\n\n\nbody line\n```python\nprint(1)";
  const html = chatgpt(typed, "<p>a</p>");
  const { page } = render(html);
  assert.equal(page.querySelector(".prompt").textContent, typed);
  assert.equal(page.querySelector(".contents") === null, true, "one round has no contents list");
  // The Markdown export still nests the prompt's heading and closes its fence.
  const url = "https://chatgpt.com/c/html";
  const markdown = exporter.extractConversation(new JSDOM(html, { url }).window.document, { url }).messages[0].markdown;
  assert.match(markdown, /^#### Title/);
  assert.match(markdown, /\n```$/);
});

test("links the site made in a prompt keep their own text and full address (review 2026-12)", () => {
  const { page } = render(chatgpt(
    `see <a href="https://example.org/研究">https://example.org/研究</a> and <a href="https://example.org/paper">the paper</a>.`,
    "<p>a</p>",
  ));
  const links = [...page.querySelectorAll(".prompt a")];
  assert.deepEqual(links.map((a) => [a.getAttribute("href"), a.textContent]), [
    ["https://example.org/研究", "https://example.org/研究"],
    ["https://example.org/paper", "the paper"],
  ]);
  assert.equal(page.querySelector(".prompt").textContent, "see https://example.org/研究 and the paper.");
});

test("an exclamation mark before a citation stays text and the citation stays a link (review 2026-12)", () => {
  const html = chatgpt("q", `<p>That works great!<a href="https://example.com/article">Source</a></p>`);
  const { page } = render(html);
  assert.equal(page.querySelectorAll(".reply img").length, 0, "no image request for the cited page");
  const anchor = page.querySelector(".reply a");
  assert.equal(anchor.getAttribute("href"), "https://example.com/article");
  assert.equal(page.querySelector(".reply p").textContent, "That works great!Source");
  const url = "https://chatgpt.com/c/html";
  const markdown = exporter.extractConversation(new JSDOM(html, { url }).window.document, { url }).messages[1].markdown;
  assert.equal(markdown, "That works great\\![Source](https://example.com/article)");
});

test("a ChatGPT source chip right after an exclamation mark stays a link (final review 2026-12)", () => {
  const html = chatgpt(
    "q",
    `<p>It ships today!<a data-testid="chatgpt-citation" href="https://example.com/news"><span><img src="https://example.com/fav.png" alt=""></span><span>Example News</span></a></p>`,
  );
  const { page } = render(html);
  assert.equal(page.querySelectorAll(".reply img").length, 0);
  assert.equal(page.querySelector(".reply a").getAttribute("href"), "https://example.com/news");
  const url = "https://chatgpt.com/c/html";
  const markdown = exporter.extractConversation(new JSDOM(html, { url }).window.document, { url }).messages[1].markdown;
  assert.equal(markdown, "It ships today\\![Example News](https://example.com/news)");
});

test("a linked image in a prompt stays an image; addresses stop at typographic punctuation and braces (final review 2026-12)", () => {
  const { page } = render(chatgpt(
    `<a href="https://example.com/full.png"><img src="https://example.com/thumb.png" alt="shot"></a> see “https://example.com/a” and \\url{https://example.com/b}…`,
    "<p>a</p>",
  ));
  const prompt = page.querySelector(".prompt");
  assert.equal(prompt.querySelector("img").getAttribute("src"), "https://example.com/thumb.png");
  assert.deepEqual([...prompt.querySelectorAll("a")].map((a) => a.getAttribute("href")), ["https://example.com/a", "https://example.com/b"]);
});

test("inline code keeps runs of spaces in both formats; code in a prompt is shown as code (final review 2026-12)", () => {
  const html = chatgpt(
    `run <code>a  b</code> then<pre><code class="language-python">print(1)\nprint(2)</code></pre>テストhttps://example.jp/x次`,
    `<p>Check <code>value == "a  b"</code> here.</p><table><thead><tr><th>A</th></tr></thead><tbody><tr><td><code>x  |  y</code></td></tr></tbody></table>`,
  );
  const { page } = render(html);
  assert.equal(page.querySelector(".reply p code").textContent, 'value == "a  b"');
  assert.equal(page.querySelector(".reply td code").textContent, "x  |  y");
  const prompt = page.querySelector(".prompt");
  assert.equal(prompt.querySelector("code").textContent, "a  b");
  assert.equal(prompt.querySelector("pre.prompt-code code.language-python").textContent, "print(1)\nprint(2)");
  assert.doesNotMatch(prompt.textContent, /```|`a/);
  assert.equal(prompt.querySelector("a").getAttribute("href"), "https://example.jp/x");
  const url = "https://chatgpt.com/c/html";
  const markdown = exporter.extractConversation(new JSDOM(html, { url }).window.document, { url }).messages[1].markdown;
  assert.match(markdown, /^Check `value == "a {2}b"` here\./);
  assert.match(markdown, /\| `x {2}\\\| {2}y` \|/);
});

test("multiline inline code stays on one line in Markdown, so later rounds stay outside code (re-check 2026-12)", () => {
  const url = "https://chatgpt.com/c/multiline";
  const html =
    `<title>T</title><main><article data-message-author-role="user"><div class="whitespace-pre-wrap">q1</div></article>` +
    `<article data-message-author-role="assistant"><div class="markdown prose"><h2>Using <code>alpha\nbeta</code></h2><p><code>one\n\`\`x\`\`\nthree</code></p></div></article>` +
    `<article data-message-author-role="user"><div class="whitespace-pre-wrap">q2</div></article>` +
    `<article data-message-author-role="assistant"><div class="markdown prose"><p>Second answer.</p></div></article></main>`;
  const conversation = exporter.extractConversation(new JSDOM(html, { url }).window.document, { url });
  // One line: a fence's info string cannot hold backticks, so this is a code span.
  assert.equal(conversation.messages[1].markdown, "#### Using `alpha beta`\n\n```one ``x`` three```");
  const document = exporter.serializeMarkdown(conversation, { exportedAt: EXPORTED_AT });
  const parsed = new JSDOM(libraries().markdownit().render(document)).window.document;
  assert.deepEqual([...parsed.querySelectorAll("h2")].map((h) => h.textContent), ["Round 1", "Round 2"]);
  assert.match(parsed.body.textContent, /Second answer\./);
  assert.equal(parsed.querySelectorAll("pre").length, 0);
});

test("equation tags: a matrix row break is not a new row, \\tag{\\text{C}} reads C, and references are matched by target (re-check 2026-12)", () => {
  const { page } = render(chatgpt(
    "q",
    `${annotation("v = \\label{eq:v} \\begin{pmatrix} 1 \\\\ 2 \\end{pmatrix} \\tag{V}", true)}` +
      `${annotation("c = 1 \\label{eq:c} \\tag{\\text{C}}", true)}` +
      `${annotation("a = 1 \\label{eq:a} \\tag{1}", true)}${annotation("b = 2 \\label{eq:b} \\tag{2}", true)}` +
      `<p>See ${annotation("\\eqref{eq:v}")}, ${annotation("\\eqref{eq:c}")} and ${annotation("x^{\\eqref{eq:a}}_{\\eqref{eq:b}}")}.</p>`,
  ));
  const refs = [...page.querySelectorAll(".reply p math")].map((math) => math.textContent);
  assert.match(refs[0], /\(V\)/);
  assert.match(refs[1], /\(C\)/);
  assert.match(refs[2], /\(1\)/);
  assert.match(refs[2], /\(2\)/);
});

test("a prompt link with a thumbnail and caption keeps both; the contents list keeps prompt code (re-check 2026-12)", () => {
  const { page } = render(
    `<title>T</title><main><article data-message-author-role="user"><div class="whitespace-pre-wrap">Compare <code>f(x)</code> with <code>g(x)</code> <a href="https://example.com/fig"><img src="https://example.com/t.png" alt="fig"> Figure 1</a></div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>A1</p></div></article>` +
      `<article data-message-author-role="user"><div class="whitespace-pre-wrap">next</div></article>` +
      `<article data-message-author-role="assistant"><div class="markdown"><p>A2</p></div></article></main>`,
  );
  const prompt = page.querySelector(".prompt");
  assert.equal(prompt.querySelector("img").getAttribute("alt"), "fig");
  assert.equal(prompt.querySelector("a").getAttribute("href"), "https://example.com/fig");
  assert.equal(prompt.querySelector("a").textContent, "Figure 1");
  assert.match(page.querySelector(".contents li a").textContent, /^Compare f\(x\) with g\(x\)/);
});

test("\\eqref in an aligned block maps each row's label to that row's tag (final review 2026-12)", () => {
  const { page } = render(chatgpt(
    "q",
    `${annotation("\\begin{aligned} a &= b \\label{first} \\tag{1a} \\\\ c &= d \\label{second} \\tag{1b} \\end{aligned}", true)}` +
      `<p>See ${annotation("\\eqref{second}")} and ${annotation("\\eqref{first}")}.</p>`,
  ));
  const refs = [...page.querySelectorAll(".reply p math")].map((math) => math.textContent);
  assert.match(refs[0], /\(1b\)/);
  assert.match(refs[1], /\(1a\)/);
});

test("\\eqref shows the tag of the labelled equation elsewhere in the conversation (review 2026-12)", () => {
  const { page } = render(chatgpt(
    "q",
    `${annotation("a = b \\label{eq-sample} \\tag{T}", true)}<p>So ${annotation("\\eqref{eq-sample}")} holds.</p>`,
  ));
  assert.match(page.querySelectorAll(".reply math")[1].textContent, /\(T\)/);
});

test("a long inline formula scrolls in its own box; tokens in code stay text (review 2026-12)", () => {
  const long = "\\sum_{i=1}^{N} \\exp\\left(\\frac{s(x, y_i)}{\\tau}\\right) + \\log \\sum_{j=1}^{M} q_j";
  const { page } = render(chatgpt(
    "q",
    `<p>Short ${annotation("x")} and long ${annotation(long)}.</p>` +
      `<table><thead><tr><th>A</th></tr></thead><tbody><tr><td><code>alpha\nbeta</code></td></tr></tbody></table>` +
      `<div class="whitespace-pre-wrap">    indented ${annotation("x+1")}</div>`,
  ));
  const inline = [...page.querySelectorAll(".reply p math")];
  assert.equal(inline[0].parentElement.localName, "p", "a short formula sits in the line");
  assert.equal(inline[1].parentElement.className, "math-inline");
  assert.match(page.querySelector(".reply td code").textContent, /^alpha\s+beta$/);
  const pre = page.querySelector(".reply pre");
  assert.equal(pre.querySelectorAll("math").length, 0);
  assert.match(pre.textContent, /indented \$x\+1\$/);
});

test("the Markdown export of the same page is unchanged by the HTML target", () => {
  const html = chatgpt("q", `<p>Let ${annotation("x")} be.</p>${annotation("a\n=\nb", true)}<div data-testid="thinking"><p>R</p></div>`);
  const url = "https://chatgpt.com/c/same";
  const markdown = exporter.extractConversation(new JSDOM(html, { url }).window.document, { url, includeThinking: true });
  assert.equal(markdown.messages[1].markdown, "Let $x$ be.\n\n$$\na\n    =\nb\n$$\n\n> **Thinking**\n>\n> R");
  assert.equal(markdown.target, undefined);
  assert.equal(markdown.htmlTokens, undefined);
});

test("serializeHtml refuses a conversation extracted for Markdown, and needs its libraries", () => {
  const url = "https://chatgpt.com/c/refuse";
  const conversation = exporter.extractConversation(new JSDOM(chatgpt("q", "<p>a</p>"), { url }).window.document, { url });
  assert.throws(() => htmlExport.serializeHtml(conversation, libraries()), /not extracted for the HTML export/);
  const htmlConversation = exporter.extractConversation(new JSDOM(chatgpt("q", "<p>a</p>"), { url }).window.document, { url, target: "html" });
  assert.throws(() => htmlExport.serializeHtml(htmlConversation, { markdownit: null, temml: null }), /libraries were not loaded/);
});

test("HTML file names end in .html, also when the template names .md", () => {
  const date = new Date("2026-12-02T10:20:30Z");
  assert.equal(exporter.createFilename("My chat", "claude", date, undefined, "html"), "claude-My-chat-20261202T102030Z.html");
  assert.equal(exporter.createFilename("x", "kimi", date, "notes/{title}.md", "html"), "notes/x.html");
  assert.equal(exporter.createFilename("x", "kimi", date, "{title}.html", "html"), "x.html");
  assert.equal(exporter.createFilename("x", "kimi", date, "{title}", "html"), "x.html");
  assert.equal(exporter.createFilename("x", "kimi", date, "{title}"), "x.md", "Markdown names are as before");
});

test("every script the worker injects passes Chrome's strict UTF-8 check (live test 2026-12)", () => {
  // Chrome refused vendor/temml/temml.min.js with "It isn't UTF-8 encoded": its
  // check rejects invalid sequences, a byte order mark and Unicode noncharacters
  // (upstream Temml has a literal U+FFFF; scripts/vendor-libs.js escapes it).
  const background = fs.readFileSync(path.join(__dirname, "..", "src", "background.js"), "utf8");
  const files = [...new Set([...background.matchAll(/"((?:src|vendor)\/[\w./-]+\.js)"/g)].map((match) => match[1]))];
  assert.ok(files.includes("vendor/temml/temml.min.js") && files.includes("src/exporter-core.js"));
  for (const file of files) {
    const bytes = fs.readFileSync(path.join(__dirname, "..", file));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    assert.notEqual(text.charCodeAt(0), 0xfeff, `${file} starts with a byte order mark`);
    for (const character of text) {
      const codePoint = character.codePointAt(0);
      assert.ok(
        !((codePoint >= 0xfdd0 && codePoint <= 0xfdef) || (codePoint & 0xfffe) === 0xfffe),
        `${file} contains the noncharacter U+${codePoint.toString(16).toUpperCase()}`,
      );
    }
  }
});

test("an HTML export pictures each visual once and shows the picture in its box (step 3)", async () => {
  const url = "https://chatgpt.com/c/visuals";
  const dom = new JSDOM(fs.readFileSync(path.join(__dirname, "fixtures", "chatgpt-visuals-2026-12-sample.html"), "utf8"), { url });
  const document = dom.window.document;
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: { scrollHeight: 400, clientHeight: 400, scrollTop: 0 } });
  const pictured = [];
  const collected = await exporter.collectVirtualizedConversation({
    document,
    window: { innerHeight: 400, scrollTo() {} },
    delayMs: 0,
    stableSteps: 2,
    captureVisual: async (element, key) => {
      pictured.push(key);
      assert.equal(element.getAttribute("data-chat-exporter-visual"), key);
      return { dataUrl: "data:image/png;base64,iVBORw0KGgo=", width: 640, height: 360 };
    },
  });
  assert.ok(pictured.length >= 2, `pictured ${pictured.join(", ")}`);
  assert.equal(new Set(pictured).size, pictured.length, "each visual is pictured once");
  assert.equal(collected.stats.visualsPictured, pictured.length);
  const visualImages = collected.pictures;
  assert.deepEqual(Object.keys(visualImages).sort(), [...pictured].sort());
  // Each picture names the visual it shows.
  assert.ok(Object.values(visualImages).every((picture) => typeof picture.title === "string" && picture.title.length > 0));

  const conversation = exporter.extractConversation(document, { url, snapshots: collected.snapshots, target: "html" });
  const { html, warnings } = htmlExport.serializeHtml(conversation, { exportedAt: EXPORTED_AT, visualImages, ...libraries() });
  const page = new JSDOM(html).window.document;
  const boxes = [...page.querySelectorAll(".visual-pictured")];
  assert.equal(boxes.length, pictured.length);
  for (const box of boxes) {
    const image = box.querySelector("img.visual-picture");
    assert.equal(image.getAttribute("src"), "data:image/png;base64,iVBORw0KGgo=");
    assert.equal(image.getAttribute("width"), "640");
  }
  assert.ok(!warnings.some((warning) => /without a picture/.test(warning)), warnings.join("\n"));

  // Without pictures, the same export names the missing ones.
  const bare = htmlExport.serializeHtml(conversation, { exportedAt: EXPORTED_AT, ...libraries() });
  assert.ok(bare.warnings.some((warning) => new RegExp(`^${pictured.length} inline visuals .* without a picture`).test(warning)), bare.warnings.join("\n"));

  // The Markdown export never pictures anything.
  const markdownDom = new JSDOM(fs.readFileSync(path.join(__dirname, "fixtures", "chatgpt-visuals-2026-12-sample.html"), "utf8"), { url });
  Object.defineProperty(markdownDom.window.document, "scrollingElement", { configurable: true, value: { scrollHeight: 400, clientHeight: 400, scrollTop: 0 } });
  const plain = await exporter.collectVirtualizedConversation({ document: markdownDom.window.document, window: { innerHeight: 400, scrollTo() {} }, delayMs: 0, stableSteps: 2 });
  assert.equal(plain.stats.visualsPictured, undefined);
  assert.equal(markdownDom.window.document.querySelectorAll("[data-chat-exporter-visual]").length, 0);
});

// Live test 2026-12-02: a Claude app that did not open (the collapsed "Used
// Excalidraw: Draw Diagram" row) was pictured as that row.
test("an app without a frame is boxed without a picture, not pictured as its tool row (step 3)", async () => {
  const url = "https://claude.ai/chat/app-rows";
  const dom = new JSDOM(
    `<title>Apps</title><main>
       <div data-testid="user-message">Draw it</div>
       <div data-testid="transcript-row" data-turn-key="r1"><div data-is-streaming="false">
         <div class="standard-markdown"><p>Drawing.</p></div>
         <div data-mcp-app-row><button data-testid="tool-cell-row"><div>Used Excalidraw: Draw Diagram</div></button></div>
         <div class="standard-markdown"><p>And as an app:</p></div>
         <div data-mcp-app-row><iframe title="Sketch: Load"></iframe></div>
       </div></div></main>`,
    { url },
  );
  const document = dom.window.document;
  const [collapsed, framed] = document.querySelectorAll("[data-mcp-app-row]");
  assert.equal(exporter.visualPictureElement(collapsed), null);
  assert.equal(exporter.visualPictureElement(framed), framed.querySelector("iframe"));

  Object.defineProperty(document, "scrollingElement", { configurable: true, value: { scrollHeight: 400, clientHeight: 400, scrollTop: 0 } });
  const pictured = [];
  const collected = await exporter.collectVirtualizedConversation({
    document,
    window: { innerHeight: 400, scrollTo() {} },
    delayMs: 0,
    stableSteps: 2,
    captureVisual: async (element) => {
      pictured.push(element);
      return { dataUrl: "data:image/png;base64,iVBORw0KGgo=", width: 640, height: 360 };
    },
  });
  assert.deepEqual(pictured, [framed]);
  assert.ok(collapsed.getAttribute("data-chat-exporter-visual"), "the collapsed row is still marked");

  const conversation = exporter.extractConversation(document, { url, snapshots: collected.snapshots, target: "html" });
  const { html, warnings } = htmlExport.serializeHtml(conversation, { exportedAt: EXPORTED_AT, visualImages: collected.pictures, ...libraries() });
  const page = new JSDOM(html).window.document;
  assert.equal(page.querySelectorAll(".visual-pictured").length, 1);
  assert.equal(page.querySelectorAll(".visual").length, 2);
  assert.ok(warnings.some((warning) => /^1 inline visual .* not drawn on the page/.test(warning)), warnings.join("\n"));
});

test("a picture that is not a well-formed PNG, JPEG or WebP data URL is ignored (step 3)", () => {
  const url = "https://chatgpt.com/c/bad-picture";
  const html = chatgpt("q", `<p>Chart:</p><svg data-chat-exporter-visual="v2-0" role="img" aria-label="Chart"><text>A</text><text>B</text><rect></rect><rect></rect><rect></rect><rect></rect><rect></rect></svg>`);
  const conversation = exporter.extractConversation(new JSDOM(html, { url }).window.document, { url, target: "html" });
  for (const dataUrl of ["javascript:alert(1)", "data:image/svg+xml;base64,PHN2Zy8+", 'data:image/png;base64,AAAA" onerror="x']) {
    const { html: page } = htmlExport.serializeHtml(conversation, { exportedAt: EXPORTED_AT, visualImages: { "v2-0": { dataUrl, width: 10, height: 10 } }, ...libraries() });
    const document = new JSDOM(page).window.document;
    assert.equal(document.querySelectorAll(".visual-pictured, img.visual-picture").length, 0, dataUrl);
    assert.equal(document.querySelectorAll(".visual").length, 1);
  }
});

// Every sanitized site fixture renders with no token left over and as many
// MathML formulas as formula tokens.
const FIXTURE_URLS = {
  chatgpt: "https://chatgpt.com/c/fixture",
  claude: "https://claude.ai/chat/fixture",
  kimi: "https://www.kimi.com/chat/fixture",
  deepseek: "https://chat.deepseek.com/a/chat/s/fixture",
  gemini: "https://gemini.google.com/app/fixture",
};
for (const file of fs.readdirSync(path.join(__dirname, "fixtures")).filter((name) => name.endsWith(".html"))) {
  for (const includeThinking of [false, true]) {
    test(`fixture ${file} renders to HTML (thinking ${includeThinking ? "on" : "off"})`, () => {
      const site = file.split("-")[0];
      const { html, page, conversation } = render(
        fs.readFileSync(path.join(__dirname, "fixtures", file), "utf8"),
        FIXTURE_URLS[site],
        { includeThinking },
      );
      assert.doesNotMatch(html, TOKEN_RE);
      const formulas = conversation.htmlTokens.items.filter((item) => item.type === "math").length;
      assert.equal(page.querySelectorAll("main math").length + page.querySelectorAll("main code.tex-source").length, formulas);
      assert.equal(page.querySelectorAll("main article.message").length, conversation.messages.length);
      assert.equal(page.querySelectorAll("script").length, 0);
    });
  }
}
