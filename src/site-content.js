// Reads what an export cannot see in the page from the site's own conversation
// data, which src/content-script.js fetches read-only with the page's sign-in:
//
// - ChatGPT: the files a reply made in its sandbox ("sandbox:/mnt/data/x.csv"
//   links, shown as file cards) and the places of its map widgets.
// - Claude: the files and artifacts a reply made, as the conversation wrote
//   them. A file comes from its Write/Edit calls (also create_file and
//   str_replace), a web page artifact from the file its publish_files call
//   published, and a document artifact (Claude Docs) from its creation and
//   the edits made to it, while every edit is one this module understands.
//   Each version is the one a reply's card showed when the reply ended.
//
// Pure functions over parsed JSON: no page, no network.
(function attachSiteContent(root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ChatMarkdownExporterSiteContent = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function createSiteContent() {
  "use strict";

  // Bump with any change; the worker re-injects a stale copy (src/background.js).
  const SITE_CONTENT_VERSION = 1;

  // ---------------------------------------------------------------- shared

  // The first JSON value that starts at text[start] ("{" or "["), parsed, with
  // where it ends; null when it does not parse.
  function jsonAt(text, start) {
    const open = text[start];
    if (open !== "{" && open !== "[") return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const character = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === "\"") inString = false;
        continue;
      }
      if (character === "\"") inString = true;
      else if (character === "{" || character === "[") depth += 1;
      else if (character === "}" || character === "]") {
        depth -= 1;
        if (depth === 0) {
          try {
            return { value: JSON.parse(text.slice(start, index + 1)), end: index + 1 };
          } catch (_error) {
            return null;
          }
        }
      }
    }
    return null;
  }

  // A tool result's text parts, joined.
  function resultText(block) {
    const content = block && block.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("");
  }

  // The first JSON object in a tool result's text (some results add prose
  // after it).
  function resultJson(block) {
    const text = resultText(block);
    const start = text.indexOf("{");
    const parsed = start >= 0 ? jsonAt(text, start) : null;
    return parsed && parsed.value && typeof parsed.value === "object" ? parsed.value : null;
  }

  function baseName(path) {
    const parts = String(path || "").split(/[\\/]/);
    return parts[parts.length - 1] || "";
  }

  // Letters and digits only, lowercased: how a card's label ("Orbit notes
  // examples") is compared with a file name ("orbit-notes-examples.csv").
  function nameKey(value) {
    return String(value || "").normalize("NFKC").toLowerCase().replace(/\.[a-z0-9]{1,8}$/i, "").replace(/[^\p{L}\p{N}]+/gu, "");
  }

  const LANGUAGES = {
    md: "markdown", markdown: "markdown", txt: "text", csv: "csv", tsv: "tsv", json: "json", jsonl: "json",
    html: "html", htm: "html", css: "css", js: "javascript", mjs: "javascript", jsx: "jsx", ts: "typescript",
    tsx: "tsx", py: "python", sh: "bash", bash: "bash", yml: "yaml", yaml: "yaml", xml: "xml", svg: "svg",
    sql: "sql", tex: "latex", bib: "bibtex", r: "r", java: "java", c: "c", h: "c", cpp: "cpp", cc: "cpp",
    hpp: "cpp", cs: "csharp", go: "go", rs: "rust", rb: "ruby", php: "php", swift: "swift", kt: "kotlin",
    toml: "toml", ini: "ini", cfg: "ini", log: "text", rst: "rst", ipynb: "json", m: "matlab", lua: "lua",
  };

  // The language of a file for its code block, from its name, else its type.
  function fileLanguage(name, mime) {
    const extension = (/\.([A-Za-z0-9]{1,8})$/.exec(String(name || "")) || [])[1];
    if (extension && LANGUAGES[extension.toLowerCase()]) return LANGUAGES[extension.toLowerCase()];
    const type = String(mime || "").toLowerCase().split(";")[0].trim();
    if (type === "text/markdown") return "markdown";
    if (type === "text/csv") return "csv";
    if (type === "text/html") return "html";
    if (type === "application/json") return "json";
    return "";
  }

  // Whether a file is text to show: by its type, else by its name.
  function isTextFile(name, mime) {
    const type = String(mime || "").toLowerCase().split(";")[0].trim();
    if (/^text\//.test(type) || /^application\/(?:json|xml|javascript|x-(?:sh|python|tex|yaml))$/.test(type) || /\+(?:json|xml)$/.test(type)) {
      return true;
    }
    if (type && type !== "application/octet-stream") return false;
    return Boolean(fileLanguage(name, ""));
  }

  // ---------------------------------------------------------------- ChatGPT

  // The messages of the branch the page shows (current_node up to the root),
  // oldest first.
  function chatGptBranch(data) {
    const mapping = data && data.mapping;
    if (!mapping || typeof mapping !== "object") return [];
    const nodes = [];
    const seen = new Set();
    for (let id = data.current_node; id && mapping[id] && !seen.has(id); id = mapping[id].parent) {
      seen.add(id);
      nodes.unshift(mapping[id]);
    }
    return nodes.map((node) => node && node.message).filter(Boolean);
  }

  function chatGptText(message) {
    const parts = message && message.content && Array.isArray(message.content.parts) ? message.content.parts : [];
    return parts.filter((part) => typeof part === "string").join("\n");
  }

  // A reply's text with its fenced code blanked out (same length), so an
  // example in a code block is never taken for the real thing.
  function withoutFencedCode(text) {
    const lines = String(text).split("\n");
    let fence = null;
    return lines.map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !/\S/.test(line.slice(marker[0].length))) {
          fence = null;
        }
        return " ".repeat(line.length);
      }
      if (marker) {
        fence = marker[1];
        return " ".repeat(line.length);
      }
      return line;
    }).join("\n");
  }

  // Files a reply made in ChatGPT's sandbox and linked ("sandbox:/mnt/data/
  // name.csv"), one per path and message, in reply order.
  function chatGptSandboxFiles(data) {
    const files = [];
    for (const message of chatGptBranch(data)) {
      if (!message.author || message.author.role !== "assistant" || typeof message.id !== "string") continue;
      const text = withoutFencedCode(chatGptText(message));
      const seen = new Set();
      for (const match of text.matchAll(/\]\(\s*<?(sandbox:[^\s)>]+)>?\s*\)/g)) {
        let path = match[1].slice("sandbox:".length);
        try {
          path = decodeURI(path);
        } catch (_error) {
          // Kept as written.
        }
        if (!path || seen.has(path)) continue;
        seen.add(path);
        files.push({ messageId: message.id, path, name: baseName(path) });
      }
    }
    return files;
  }

  // The places of ChatGPT's map widgets (genui {"map_widget_v2": {points}}),
  // in reply order.
  function chatGptMaps(data) {
    const maps = [];
    for (const message of chatGptBranch(data)) {
      if (!message.author || message.author.role !== "assistant" || typeof message.id !== "string") continue;
      const text = withoutFencedCode(chatGptText(message));
      // The marker is "genui" and its JSON, set apart by private-use
      // characters in the stored text: genui{...} (matched
      // as src/visual-replay.js matches a chart's).
      const marker = /genui[^{}"\n]{0,3}(?=\{)/g;
      let found;
      while ((found = marker.exec(text))) {
        const parsed = jsonAt(text, found.index + found[0].length);
        if (!parsed) continue;
        marker.lastIndex = parsed.end;
        const widget = parsed.value && (parsed.value.map_widget_v2 || parsed.value.map_widget);
        const points = widget && Array.isArray(widget.points) ? widget.points : null;
        if (!points) continue;
        maps.push({
          messageId: message.id,
          points: points
            .filter((point) => point && typeof point === "object")
            .map((point) => ({
              name: typeof point.name === "string" ? point.name : "",
              address: typeof point.address === "string" ? point.address : "",
              icon: typeof point.icon === "string" ? point.icon : "",
            }))
            .filter((point) => point.name || point.address),
        });
      }
    }
    return maps;
  }

  // ---------------------------------------------------------------- Claude

  // The messages of the branch the page shows (current_leaf_message_uuid up
  // to the root), oldest first.
  function claudeBranch(data) {
    const messages = data && Array.isArray(data.chat_messages) ? data.chat_messages : [];
    const byId = new Map(messages.filter((message) => message && message.uuid).map((message) => [message.uuid, message]));
    const leaf = data && data.current_leaf_message_uuid;
    if (!leaf || !byId.has(leaf)) return messages.slice();
    const branch = [];
    const seen = new Set();
    for (let id = leaf; id && byId.has(id) && !seen.has(id); id = byId.get(id).parent_message_uuid) {
      seen.add(id);
      branch.unshift(byId.get(id));
    }
    return branch;
  }

  const WRITE_TOOLS = new Set(["Write", "create_file"]);
  const EDIT_TOOLS = new Set(["Edit", "str_replace", "str_replace_based_edit_tool"]);

  // The files and artifacts each reply made, as versions:
  // { messageId, turnKey, kind: "file" | "page" | "document", id, name, title,
  //   language, text } where turnKey is the prompt's id (the page's
  // data-turn-key) and id the artifact's id (the card's address) or the file's
  // path. A version whose content could not be followed has text null.
  function claudeVersions(data) {
    const files = new Map(); // path -> text (null: unknown)
    const pages = new Map(); // artifact id -> { files: Map(as -> text), title }
    const documents = new Map(); // node id -> document state
    const documentByArtifact = new Map(); // artifact id -> node id
    const versions = [];

    const write = (path, text) => files.set(path, typeof text === "string" ? text : null);
    const edit = (path, oldText, newText, all) => {
      const current = files.get(path);
      if (typeof current !== "string" || typeof oldText !== "string" || typeof newText !== "string" || !oldText) {
        files.set(path, null);
        return;
      }
      if (all) {
        files.set(path, current.split(oldText).join(newText));
      } else {
        const at = current.indexOf(oldText);
        files.set(path, at < 0 ? null : current.slice(0, at) + newText + current.slice(at + oldText.length));
      }
    };

    for (const message of claudeBranch(data)) {
      if (!message || message.sender !== "assistant") continue;
      const uses = new Map();
      const touched = new Map(); // key -> () => version
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_use" && typeof block.id === "string") {
          uses.set(block.id, block);
          continue;
        }
        if (block.type !== "tool_result" || block.is_error) continue;
        const use = uses.get(block.tool_use_id);
        if (!use || !use.input || typeof use.input !== "object") continue;
        const input = use.input;
        const name = String(use.name || "");
        if (WRITE_TOOLS.has(name)) {
          write(String(input.file_path || input.path || ""), typeof input.content === "string" ? input.content : input.file_text);
        } else if (EDIT_TOOLS.has(name) && (input.command === undefined || input.command === "str_replace")) {
          edit(String(input.file_path || input.path || ""), input.old_string !== undefined ? input.old_string : input.old_str,
            input.new_string !== undefined ? input.new_string : input.new_str, Boolean(input.replace_all));
        } else if (/(?:^|__)SendUserFile$|(?:^|__)present_files$/.test(name)) {
          const sent = Array.isArray(input.files) ? input.files : Array.isArray(input.filepaths) ? input.filepaths : [];
          for (const entry of sent) {
            const path = typeof entry === "string" ? entry : entry && (entry.path || entry.file_path);
            if (typeof path !== "string" || !path) continue;
            const text = files.has(path) ? files.get(path) : null;
            touched.set(`file:${path}`, () => ({
              kind: "file", id: path, name: baseName(path), title: baseName(path),
              language: fileLanguage(baseName(path), ""), text,
            }));
          }
        } else if (/(?:^|__)publish_files$/.test(name)) {
          const result = resultJson(block);
          const slug = (result && typeof result.slug === "string" && result.slug) || (typeof input.slug === "string" ? input.slug : "");
          if (!slug) continue;
          const page = pages.get(slug) || { files: new Map(), title: "" };
          if (input.mode !== "patch") page.files = new Map();
          if (typeof input.title === "string" && input.title) page.title = input.title;
          for (const entry of Array.isArray(input.files) ? input.files : []) {
            if (!entry || typeof entry !== "object") continue;
            const as = String(entry.as || baseName(entry.path || ""));
            const path = typeof entry.path === "string" ? entry.path : "";
            if (entry.content === null || entry.delete === true) {
              page.files.delete(as);
            } else if (typeof entry.content === "string") {
              page.files.set(as, entry.content);
            } else if (path) {
              page.files.set(as, files.has(path) ? files.get(path) : null);
            }
          }
          pages.set(slug, page);
          touched.set(`page:${slug}`, () => {
            // Its index.html, else its only web page.
            const htmlFiles = [...page.files.keys()].filter((as) => /\.html?$/i.test(as));
            const index = page.files.has("index.html") ? page.files.get("index.html")
              : htmlFiles.length === 1 ? page.files.get(htmlFiles[0]) : null;
            return { kind: "page", id: slug, name: "index.html", title: page.title, language: "html", text: typeof index === "string" ? index : null };
          });
        // The connector's tools are named with a prefix ("mcp__Claude_Docs__",
        // or with the connector's source before it: "mcp__claude_ai_Claude_Docs__").
        } else if (/(?:^|_)Claude_Docs__batch$/.test(name)) {
          const created = createdDocument(input, block);
          if (created) {
            documents.set(created.node, created.state);
          }
        } else if (/(?:^|_)Claude_Docs__update$/.test(name)) {
          const container = input.container && typeof input.container === "object" ? input.container : {};
          const artifact = typeof container.id === "string" ? container.id : "";
          const node = input.ref && typeof input.ref.id === "string" ? input.ref.id : documentByArtifact.get(artifact) || "";
          if (!artifact || !node) continue;
          documentByArtifact.set(artifact, node);
          const state = documents.get(node) || { blocks: [], broken: true, title: "" };
          documents.set(node, state);
          applyDocumentUpdate(state, input, resultJson(block));
          touched.set(`document:${artifact}`, () => ({
            kind: "document", id: artifact, name: "", title: state.title, language: "markdown",
            text: state.broken ? null : documentMarkdown(state),
          }));
        }
      }
      for (const make of touched.values()) {
        versions.push({ messageId: message.uuid, turnKey: message.parent_message_uuid || "", ...make() });
      }
    }
    return versions;
  }

  // ------------------------------------------------- Claude Docs documents
  //
  // A document is a list of top-level blocks, each with the id the Docs
  // server gave it (from its replies' XML) and its Markdown. The creation's
  // skeleton holds <?claude block KEY?> placeholders: "pending" sections to
  // fill, a date, a mention. Edits replace, insert or delete blocks by id with
  // Markdown. Anything else (a suggestion, a table edit, an id the replies
  // never named) breaks the document: its later versions are left to the link.

  function createdDocument(input, block) {
    const create = input && input.container && input.container.create;
    const doc = create && create.doc;
    if (!doc || typeof doc.markdown !== "string") return null;
    const result = resultJson(block);
    const acks = result && Array.isArray(result.acks) ? result.acks : [];
    const ack = acks.find((entry) => entry && typeof entry.id === "string" && typeof entry.xml === "string");
    if (!ack) return null;
    const placeholders = doc.blocks && typeof doc.blocks === "object" ? doc.blocks : {};
    const state = { blocks: [], broken: false, title: typeof create.name === "string" ? create.name : "" };
    const ids = topLevelIds(ack.xml, ack.session);
    const markdown = splitMarkdownBlocks(doc.markdown).map((text) => fillPlaceholders(text, placeholders));
    // A skeleton block that is only one placeholder is that block (a pending
    // section stays empty until it is filled); the ids follow the skeleton.
    const keys = ack.keys && typeof ack.keys === "object" ? ack.keys : {};
    if (ids.length !== markdown.length) {
      state.broken = true;
    }
    markdown.forEach((text, index) => {
      const only = /^<\?claude block ([\w-]+)\?>$/.exec(splitMarkdownBlocks(doc.markdown)[index].trim());
      const pendingKey = only && placeholders[only[1]] && placeholders[only[1]].type === "pending" ? only[1] : "";
      let id = ids[index] || null;
      if (pendingKey && Array.isArray(keys[pendingKey]) && keys[pendingKey].length === 1) {
        id = qualifyId(String(keys[pendingKey][0]), ack.session);
      }
      state.blocks.push({ id, markdown: pendingKey ? "" : text });
    });
    return { node: ack.id, state };
  }

  // The skeleton's inline placeholders: a date shows its value, a mention
  // (a person the export cannot name) nothing, the rest their kind.
  function fillPlaceholders(text, placeholders) {
    if (!/<\?claude block [\w-]+\?>/.test(text)) return text;
    // A separator left with nothing on one side ("2026-12-03 · " once the
    // mention is gone) goes too.
    return text
      .replace(/<\?claude block ([\w-]+)\?>/g, (_match, key) => {
        const placeholder = placeholders[key];
        if (!placeholder || typeof placeholder !== "object") return "";
        if (placeholder.type === "date") return String(placeholder.value || "");
        if (placeholder.type === "pending" || placeholder.type === "mention") return "";
        return `[${placeholder.type || "block"}]`;
      })
      .replace(/^[ \t]*[·•|][ \t]*|[ \t]*[·•|][ \t]*$/g, "")
      .trim();
  }

  function applyDocumentUpdate(state, input, result) {
    if (state.broken) return;
    const payload = input && input.payload;
    const ops = payload && Array.isArray(payload.ops) ? payload.ops : null;
    if (!ops || payload.suggest || !result || typeof result.xml !== "string") {
      state.broken = true;
      return;
    }
    // The reply's XML lists the blocks each op wrote, op by op.
    const written = opBlocks(result.xml, result.session);
    for (let index = 0; index < ops.length && !state.broken; index += 1) {
      const op = ops[index] || {};
      const targetIds = op.target && Array.isArray(op.target.ids) ? op.target.ids.map(String) : [];
      const positions = targetIds.map((id) => state.blocks.findIndex((entry) => entry.id === id));
      if (targetIds.length === 0 || positions.some((position) => position < 0) || (op.target && op.target.kind && op.target.kind !== "blocks")) {
        state.broken = true;
        break;
      }
      if (op.op === "delete") {
        state.blocks = state.blocks.filter((entry) => !targetIds.includes(entry.id));
        continue;
      }
      const source = op.op === "replace" ? op.with : op.op === "insert" ? op.source : null;
      const content = source && source.as === "markdown" && source.from && typeof source.from.content === "string"
        ? source.from.content
        : null;
      if (content === null) {
        state.broken = true;
        break;
      }
      const texts = splitMarkdownBlocks(content);
      const ids = written[index] || [];
      const blocks = texts.map((text, at) => ({ id: ids.length === texts.length ? ids[at] : null, markdown: text }));
      const first = Math.min(...positions);
      const last = Math.max(...positions);
      if (op.op === "replace") {
        state.blocks.splice(first, last - first + 1, ...blocks);
      } else if (op.op === "insert") {
        state.blocks.splice(op.side === "before" ? first : last + 1, 0, ...blocks);
      } else {
        state.blocks = state.blocks.slice();
        state.broken = true;
      }
    }
  }

  function documentMarkdown(state) {
    return state.blocks.map((entry) => entry.markdown).filter((text) => text.trim()).join("\n\n");
  }

  // Ids of the top-level elements of <doc>...</doc>; "." ids are relative to
  // the reply's session.
  function topLevelIds(xml, session) {
    return opBlocks(xml, session).flat();
  }

  // Top-level elements' ids per <doc> element (one per op).
  function opBlocks(xml, session) {
    const out = [];
    for (const doc of String(xml || "").matchAll(/<doc\b[^>]*>([\s\S]*?)<\/doc>/g)) {
      const ids = [];
      let depth = 0;
      for (const tag of doc[1].matchAll(/<(\/?)([a-z][\w-]*)\b([^>]*?)(\/?)>/gi)) {
        const closing = tag[1] === "/";
        const selfClosing = tag[4] === "/";
        if (closing) {
          depth -= 1;
          continue;
        }
        if (depth === 0) {
          const id = (/\bid='([^']*)'/.exec(tag[3]) || /\bid="([^"]*)"/.exec(tag[3]) || [])[1];
          if (tag[2] !== "gap") ids.push(id ? qualifyId(id, session) : null);
        }
        if (!selfClosing) depth += 1;
      }
      out.push(ids);
    }
    return out;
  }

  function qualifyId(id, session) {
    if (/^\.\d+$/.test(id)) return `${session || ""}${id}`;
    if (/^\d+$/.test(id)) return `${session || ""}.${id}`;
    return id;
  }

  // Top-level Markdown blocks: paragraphs and headings apart, a list (loose or
  // tight) as one block, a fenced code block whole.
  function splitMarkdownBlocks(markdown) {
    const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
    const blocks = [];
    let current = [];
    let fence = null;
    let blankBefore = false;
    const isListLine = (line) => /^\s{0,3}(?:[-*+]|\d{1,9}[.)])\s+/.test(line);
    const flush = () => {
      if (current.length > 0) blocks.push(current.join("\n").trim());
      current = [];
    };
    for (const line of lines) {
      if (fence) {
        current.push(line);
        const marker = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
        if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
        continue;
      }
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (!line.trim()) {
        blankBefore = true;
        continue;
      }
      const continuesList = current.length > 0 && isListLine(current[0]) && (isListLine(line) || /^\s{2,}\S/.test(line));
      if (blankBefore && !continuesList) flush();
      // A loose list keeps its blank lines (they make it loose, and keep a
      // continuation paragraph its own).
      else if (blankBefore && current.length > 0) current.push("");
      if (!blankBefore && current.length > 0 && /^ {0,3}#{1,6}\s/.test(line)) flush();
      blankBefore = false;
      current.push(line);
      if (/^ {0,3}#{1,6}\s/.test(line) && !open) flush();
      if (open) fence = open[1];
    }
    flush();
    return blocks.filter(Boolean);
  }

  return {
    __version: SITE_CONTENT_VERSION,
    chatGptSandboxFiles,
    chatGptMaps,
    claudeVersions,
    fileLanguage,
    isTextFile,
    nameKey,
    // For tests.
    __internals: { jsonAt, splitMarkdownBlocks, opBlocks, withoutFencedCode },
  };
});
