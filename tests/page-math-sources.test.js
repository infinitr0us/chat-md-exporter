// src/page-math-sources.js runs in the page's own world before an export and
// copies math sources that only the page's components hold (Kimi, live 2026-12)
// onto the formula elements. These tests give it a Vue-shaped vnode tree.
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const exporter = require("../src/exporter-core.js");
const { JSDOM } = require("./dom-helpers.js");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "page-math-sources.js"), "utf8");
const URL = "https://www.kimi.ai/chat/math";

const wrapper = (id, text) =>
  `<span class="katex-wrapper" id="${id}"><span class="katex-container"><span class="katex"><span class="katex-html" aria-hidden="true">${text}</span></span></span></span>`;

const KIMI_PAGE =
  `<div id="app"><div class="chat-detail-main">` +
  `<div class="chat-content-item chat-content-item-user" data-archer-id="u1"><div class="user-content">q</div></div>` +
  `<div class="chat-content-item chat-content-item-assistant" data-archer-id="a1"><div class="markdown">` +
  `<div class="paragraph">Let ${wrapper("inline", "x∈Rd")} be given.</div>` +
  `<div class="katex-wrapper" id="display"><span class="katex-display"><span class="katex"><span class="katex-html" aria-hidden="true">L=−logZ</span></span></span></div>` +
  `<div class="paragraph">Use <code id="code">x+1</code> and <span id="plain">y</span>.</div>` +
  `</div></div></div></div>`;

const component = (props, element, children = []) => ({ component: { props, subTree: { el: element, children } } });

function kimiDocument(url = URL, html = KIMI_PAGE) {
  const dom = new JSDOM(html, { url, runScripts: "outside-only" });
  const document = dom.window.document;
  return { dom, document, el: (id) => document.getElementById(id) };
}

function standardTree({ document, el }) {
  // Shaped like Vue 3: the container's _vnode, component instances with props
  // and a subTree whose el is the rendered element; mdast nodes as props.node.
  document.getElementById("app")._vnode = {
    children: [
      component({ node: { type: "root" } }, el("app"), [
        component({ node: { type: "inlineMath", value: "x\\in\\mathbb{R}^{d}" }, displayMode: false }, el("inline")),
        { suspense: { activeBranch: component({ node: { type: "math", value: "\\mathcal{L}=-\\log Z" }, displayMode: true }, el("display")) } },
        component({ node: { type: "inlineCode", value: "x+1" } }, el("code")),
        // A math node whose element shows no rendered formula is left alone.
        component({ node: { type: "inlineMath", value: "y" } }, el("plain")),
      ]),
    ],
  };
}

const refresh = (document) => document.dispatchEvent(new document.defaultView.CustomEvent("chat-markdown-exporter:refresh-sources"));

test("Kimi formulas get their TeX source from the page's components", () => {
  const page = kimiDocument();
  standardTree(page);
  const tagged = page.dom.window.eval(SOURCE);

  assert.equal(tagged, 2);
  assert.equal(page.el("inline").getAttribute("data-latex"), "x\\in\\mathbb{R}^{d}");
  assert.equal(page.el("inline").hasAttribute("data-math-display"), false);
  assert.equal(page.el("display").getAttribute("data-latex"), "\\mathcal{L}=-\\log Z");
  assert.equal(page.el("display").getAttribute("data-math-display"), "true");
  assert.equal(page.el("code").hasAttribute("data-latex"), false);
  assert.equal(page.el("plain").hasAttribute("data-latex"), false);

  const conversation = exporter.extractConversation(page.document, { url: URL });
  assert.equal(
    conversation.messages[1].markdown,
    "Let $x\\in\\mathbb{R}^{d}$ be given.\n\n$$\n\\mathcal{L}=-\\log Z\n$$\n\nUse `x+1` and y.",
  );
  assert.ok(!conversation.warnings.some((w) => /without an embedded TeX source/.test(w)), conversation.warnings.join("\n"));
});

test("without the page step Kimi formulas stay flattened text with a warning", () => {
  const page = kimiDocument();
  const conversation = exporter.extractConversation(page.document, { url: URL });
  assert.equal(conversation.messages[1].markdown, "Let x∈Rd be given.\n\nL=−logZ\n\nUse `x+1` and y.");
  assert.ok(conversation.warnings.some((w) => /without an embedded TeX source/.test(w)));
});

test("the page step does nothing on other sites or without a Vue tree", () => {
  const other = kimiDocument("https://chatgpt.com/c/math");
  standardTree(other);
  assert.equal(other.dom.window.eval(SOURCE), 0);
  assert.equal(other.document.querySelectorAll("[data-latex]").length, 0);

  const bare = kimiDocument("https://www.kimi.com/chat/math");
  assert.equal(bare.dom.window.eval(SOURCE), 0);

  const broken = kimiDocument("https://kimi.moonshot.cn/chat/math");
  standardTree(broken);
  Object.defineProperty(broken.document.getElementById("app")._vnode, "children", { get() { throw new Error("detached"); } });
  assert.equal(broken.dom.window.eval(SOURCE), 0);
});

test("a refresh before each capture follows changed, remounted and re-classified formulas", () => {
  const page = kimiDocument();
  standardTree(page);
  page.dom.window.eval(SOURCE);
  const tree = page.document.getElementById("app")._vnode.children[0].component.subTree.children;

  // The inline formula's source changes in place.
  tree[0].component.props.node.value = "y_i";
  // The display formula is remounted on a new element and becomes inline.
  const fresh = page.document.createElement("span");
  fresh.className = "katex-wrapper";
  fresh.innerHTML = `<span class="katex"><span class="katex-html" aria-hidden="true">z</span></span>`;
  const oldDisplay = page.el("display");
  assert.equal(oldDisplay.getAttribute("data-math-display"), "true");
  oldDisplay.replaceWith(fresh);
  const old = tree[1].suspense.activeBranch.component;
  old.props = { node: { type: "inlineMath", value: "z" }, displayMode: false };
  old.subTree.el = fresh;

  refresh(page.document);
  assert.equal(page.el("inline").getAttribute("data-latex"), "y_i");
  assert.equal(fresh.getAttribute("data-latex"), "z");
  assert.equal(fresh.hasAttribute("data-math-display"), false);

  // The replaced element no longer carries the stale source.
  assert.equal(oldDisplay.hasAttribute("data-latex"), false);
  assert.equal(oldDisplay.hasAttribute("data-math-display"), false);

  // Tagged elements are held weakly, so a conversation the user leaves can be freed.
  const state = page.dom.window.__chatMarkdownExporterMathSources;
  assert.ok(state.tagged.size > 0);
  for (const ref of state.tagged) {
    assert.equal(typeof ref.deref, "function");
  }
});

test("a component's root with prose or several formulas only tags an unambiguous formula", () => {
  const page = kimiDocument(URL,
    `<div id="app"><div class="chat-content-item chat-content-item-assistant" data-archer-id="a1"><div class="markdown">` +
      `<div class="paragraph" id="p1">Compare ${wrapper("one", "x")} here.</div>` +
      `<div class="paragraph" id="p2">Both ${wrapper("two", "x")} and ${wrapper("three", "y")}.</div>` +
      `<div class="paragraph">Inner root ${wrapper("four", "xi")}.</div>` +
      `<div class="paragraph" id="p5">Fragment ${wrapper("five", "w")}.</div>` +
      `</div></div></div>`);
  const { document, el } = page;
  const inner = el("four").querySelector(".katex");
  const anchor = document.createComment("");
  document.getElementById("app")._vnode = {
    children: [
      component({ node: { type: "inlineMath", value: "x_1" } }, el("p1")),
      component({ node: { type: "inlineMath", value: "x_2" } }, el("p2")),
      component({ node: { type: "inlineMath", value: "x_i" } }, inner),
      { component: { props: { node: { type: "inlineMath", value: "w_0" } }, subTree: { el: anchor, children: [{ el: el("five") }] } } },
    ],
  };
  page.dom.window.eval(SOURCE);

  assert.equal(el("p1").hasAttribute("data-latex"), false, "the paragraph keeps its prose");
  assert.equal(el("one").getAttribute("data-latex"), "x_1");
  assert.equal(el("two").hasAttribute("data-latex"), false, "two formulas are ambiguous");
  assert.equal(el("three").hasAttribute("data-latex"), false);
  assert.equal(el("four").getAttribute("data-latex"), "x_i", "the wrapper the core reads carries the source");
  assert.equal(el("five").getAttribute("data-latex"), "w_0", "a fragment's child is found");

  const conversation = exporter.extractConversation(document, { url: URL });
  assert.equal(
    conversation.messages[0].markdown,
    "Compare $x_1$ here.\n\nBoth x and y.\n\nInner root $x_i$.\n\nFragment $w_0$.",
  );
});

test("the collector's refresh reaches the page step, so a formula changed before capture exports current TeX", async () => {
  const page = kimiDocument();
  standardTree(page);
  page.dom.window.eval(SOURCE);
  const tree = page.document.getElementById("app")._vnode.children[0].component.subTree.children;
  tree[0].component.props.node.value = "y_i";

  const document = page.document;
  Object.defineProperty(document, "scrollingElement", { configurable: true, value: { scrollHeight: 400, clientHeight: 400, scrollTop: 0 } });
  const collected = await exporter.collectVirtualizedConversation({
    document,
    window: { innerHeight: 400, scrollTo() {} },
    delayMs: 0,
    stableSteps: 2,
  });
  const conversation = exporter.extractConversation(document, { url: URL, snapshots: collected.snapshots });
  assert.match(conversation.messages[1].markdown, /^Let \$y_i\$ be given\./);
});
