// Runs in the page's own JavaScript context (chrome.scripting world "MAIN") right
// before an export; the rest of the extension runs in the isolated world, apart
// from the Gemini Canvas code reader in src/background.js.
//
// Kimi renders KaTeX as HTML only, so the TeX source of a formula is not in the
// DOM and the export would fall back to flattened text ("x∈Rd"). Its Vue
// components still hold the source: one mdast node per formula ({ type:
// "inlineMath" | "math", value: TeX }). This copies each source onto the
// formula's element as data-latex (plus data-math-display for display math),
// the attributes the exporter core already reads.
//
// It tags once when injected and again whenever the collector announces a
// capture pass (the "chat-markdown-exporter:refresh-sources" event, dispatched
// by the core before it clones the turns), so formulas mounted, remounted or
// changed while the conversation is scrolled get current sources. It reads page
// state and writes only those two attributes, and removes them again from
// elements it tagged earlier that no longer show a formula; any failure leaves
// the core's flattened-text fallback in place.
(function installPageMathSources() {
  const EVENT = "chat-markdown-exporter:refresh-sources";
  const STATE_KEY = "__chatMarkdownExporterMathSources";
  const MATH_SELECTOR = ".katex-wrapper, .katex-display, .katex";

  const host = String(location.hostname || "").toLowerCase();
  const isKimi = /(^|\.)kimi\.(com|ai)$/.test(host) || host === "kimi.moonshot.cn";
  if (!isKimi) {
    return 0;
  }

  // A later injection (another export, or a newer extension version) replaces
  // the listener of an earlier one instead of adding a second.
  const previous = window[STATE_KEY];
  if (previous && typeof previous.handler === "function") {
    document.removeEventListener(EVENT, previous.handler, true);
  }
  const state = { handler: null, tagged: (previous && previous.tagged) || new Set() };
  state.handler = () => {
    tagAll(state);
  };
  window[STATE_KEY] = state;
  document.addEventListener(EVENT, state.handler, true);
  return tagAll(state);

  function tagAll(current) {
    let tagged = 0;
    const now = new Map();
    try {
      const root = document.querySelector("#app");
      const start = root && root._vnode;
      if (start && typeof start === "object") {
        walk(start, now);
      }
    } catch (_error) {
      // a broken tree: keep what was found so far
    }
    for (const [element, source] of now) {
      try {
        element.setAttribute("data-latex", source.tex);
        if (source.display) {
          element.setAttribute("data-math-display", "true");
        } else {
          element.removeAttribute("data-math-display");
        }
        tagged += 1;
      } catch (_error) {
        // skip this element
      }
    }
    // Elements tagged by an earlier pass that no longer show a formula. Held
    // weakly: a conversation the user has left must not stay in memory.
    for (const ref of current.tagged) {
      const element = ref && typeof ref.deref === "function" ? ref.deref() : null;
      if (element && !now.has(element)) {
        try {
          element.removeAttribute("data-latex");
          element.removeAttribute("data-math-display");
        } catch (_error) {
          // detached or foreign: nothing to clean
        }
      }
    }
    current.tagged = typeof WeakRef === "function"
      ? new Set([...now.keys()].map((element) => new WeakRef(element)))
      : new Set();
    return tagged;
  }

  function walk(start, found) {
    const seenVnodes = new Set();
    const seenInstances = new Set();
    const stack = [start];
    while (stack.length > 0 && seenVnodes.size < 500000) {
      const vnode = stack.pop();
      if (!vnode || typeof vnode !== "object" || seenVnodes.has(vnode)) {
        continue;
      }
      seenVnodes.add(vnode);
      try {
        const instance = vnode.component;
        if (instance && typeof instance === "object" && !seenInstances.has(instance)) {
          seenInstances.add(instance);
          const source = formulaSource(instance);
          if (source) {
            const element = formulaElement(instance.subTree);
            if (element && !found.has(element)) {
              found.set(element, source);
            }
          }
          if (instance.subTree) {
            stack.push(instance.subTree);
          }
        }
        if (vnode.suspense && vnode.suspense.activeBranch) {
          stack.push(vnode.suspense.activeBranch);
        }
        if (Array.isArray(vnode.children)) {
          for (const child of vnode.children) {
            stack.push(child);
          }
        }
      } catch (_error) {
        // one component with a throwing getter does not end the walk
      }
    }
  }

  function formulaSource(instance) {
    const props = instance.props;
    const node = props && props.node;
    if (!node || (node.type !== "inlineMath" && node.type !== "math") || typeof node.value !== "string") {
      return null;
    }
    const tex = node.value.trim();
    return tex ? { tex, display: node.type === "math" || props.displayMode === true } : null;
  }

  // The one formula element a component renders: its root itself (or the
  // formula wrapper around it), or the single formula inside its root(s),
  // including a fragment's children. Several formulas, or none, leave the
  // component untagged rather than guessing.
  function formulaElement(subTree) {
    const candidates = new Set();
    for (const element of rootElements(subTree, 0)) {
      const outer = outermostFormula(element);
      if (outer) {
        candidates.add(outer);
        continue;
      }
      for (const inner of element.querySelectorAll(MATH_SELECTOR)) {
        const top = outermostFormula(inner);
        if (top && element.contains(top)) {
          candidates.add(top);
        }
      }
    }
    return candidates.size === 1 ? candidates.values().next().value : null;
  }

  function outermostFormula(element) {
    let top = null;
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      if (node.matches(MATH_SELECTOR)) {
        top = node;
      }
    }
    return top;
  }

  function rootElements(vnode, depth) {
    if (!vnode || typeof vnode !== "object" || depth > 4) {
      return [];
    }
    const element = vnode.el;
    if (element && element.nodeType === 1) {
      return [element];
    }
    if (vnode.component && vnode.component.subTree) {
      return rootElements(vnode.component.subTree, depth + 1);
    }
    if (Array.isArray(vnode.children)) {
      return vnode.children.flatMap((child) => rootElements(child, depth + 1));
    }
    return [];
  }
})();
