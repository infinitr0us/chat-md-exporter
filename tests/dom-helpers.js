const { JSDOM } = require("jsdom");

function doc(url, title, children = []) {
  const dom = new JSDOM(`<!doctype html><html><head><title></title></head><body></body></html>`, { url });
  const document = dom.window.document;
  document.title = title;
  for (const child of children) {
    document.body.appendChild(child._build(document));
  }
  document.__dom = dom;
  return document;
}

function el(tagName, attrs = {}, children = []) {
  return {
    _build(document) {
      const node = document.createElement(tagName);
      for (const [key, value] of Object.entries(attrs)) {
        node.setAttribute(key, String(value));
      }
      for (const child of children) {
        node.appendChild(child._build(document));
      }
      return node;
    },
  };
}

function text(value) {
  return {
    _build(document) {
      return document.createTextNode(String(value));
    },
  };
}

function p(children) {
  return el("p", {}, children);
}

function mathTex(tex, display = false) {
  const katex = el("span", { class: "katex" }, [
    el("span", { class: "katex-mathml" }, [
      el("math", {}, [
        el("semantics", {}, [
          el("annotation", { encoding: "application/x-tex" }, [text(tex)]),
        ]),
      ]),
    ]),
  ]);
  return display ? el("div", { class: "katex-display" }, [katex]) : katex;
}

module.exports = { doc, el, text, p, mathTex, JSDOM };
