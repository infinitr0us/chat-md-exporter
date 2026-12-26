// Reads what an export cannot see in the page from the site's own conversation
// data, which src/content-script.js fetches read-only with the page's sign-in:
//
// - ChatGPT: the files a reply made in its sandbox ("sandbox:/mnt/data/x.csv"
//   links, shown as file cards), the places of its map widgets, and the
//   addresses of the sources a reply cites.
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
  const SITE_CONTENT_VERSION = 4;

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

  // The fence a line opens ("```js", "~~~"), or null. A backtick fence's info
  // string has no backtick: "```code``` text" is a code span, not a fence.
  function fenceOpening(line) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!marker || (marker[1][0] === "`" && marker[2].includes("`"))) return null;
    return marker[1];
  }

  function closesFence(line, fence) {
    const marker = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
    return Boolean(marker && marker[1][0] === fence[0] && marker[1].length >= fence.length);
  }

  // A reply's text with its fenced code blanked out (same length), so an
  // example in a code block is never taken for the real thing.
  function withoutFencedCode(text) {
    const lines = String(text).split("\n");
    let fence = null;
    return lines.map((line) => {
      if (fence) {
        if (closesFence(line, fence)) {
          fence = null;
        }
        return " ".repeat(line.length);
      }
      const opening = fenceOpening(line);
      if (opening) {
        fence = opening;
        return " ".repeat(line.length);
      }
      return line;
    }).join("\n");
  }

  // The JSON objects after each "genui" marker in a text, in order, outside
  // fenced code and code spans: a marker quoted in code is an example. The
  // stored text sets the marker apart with private-use characters
  // (genui{...}); src/visual-replay.js reads charts the same way.
  function genuiObjects(text) {
    const source = String(text || "");
    const objects = [];
    let at = 0;
    let lineStart = true;
    while (at < source.length) {
      if (lineStart) {
        const lineEnd = source.indexOf("\n", at);
        const line = source.slice(at, lineEnd < 0 ? source.length : lineEnd);
        const fence = fenceOpening(line);
        if (fence) {
          // Skip to the line that closes it (or the end).
          let next = lineEnd < 0 ? source.length : lineEnd + 1;
          while (next < source.length) {
            const end = source.indexOf("\n", next);
            const current = source.slice(next, end < 0 ? source.length : end);
            next = end < 0 ? source.length : end + 1;
            if (closesFence(current, fence)) break;
          }
          at = next;
          lineStart = true;
          continue;
        }
      }
      const character = source[at];
      if (character === "`") {
        let run = 1;
        while (source[at + run] === "`") run += 1;
        // The span ends at the next run of exactly as many backticks within
        // the paragraph; without one, the backticks are text.
        const paragraphEnd = source.indexOf("\n\n", at);
        const limit = paragraphEnd < 0 ? source.length : paragraphEnd;
        const closing = new RegExp(`(?<!\`)\`{${run}}(?!\`)`, "g");
        closing.lastIndex = at + run;
        const found = closing.exec(source);
        at = found && found.index < limit ? found.index + run : at + run;
        lineStart = false;
        continue;
      }
      if (source.startsWith("genui", at)) {
        const marker = /^genui[^{}"\n]{0,3}(?=\{)/.exec(source.slice(at, at + 12));
        const parsed = marker ? jsonAt(source, at + marker[0].length) : null;
        if (parsed) {
          objects.push(parsed.value);
          at = parsed.end;
          lineStart = false;
          continue;
        }
      }
      lineStart = character === "\n";
      at += 1;
    }
    return objects;
  }

  // The genui objects of a message: from its text, else from the content
  // references that name them. Some clients get the reply rewritten (ChatGPT's
  // component layout of 2026-12 stores "<MapWidgetV2 points={...}/>" in the
  // text), while each widget's reference keeps the marker as written.
  function chatGptWidgets(message, pick) {
    const fromText = genuiObjects(chatGptText(message)).map(pick).filter(Boolean);
    if (fromText.length > 0) return fromText;
    const references = message.metadata && Array.isArray(message.metadata.content_references)
      ? message.metadata.content_references.filter((reference) => reference && typeof reference.matched_text === "string" && reference.matched_text.includes("genui"))
      : [];
    return references
      .map((reference, order) => ({ reference, order }))
      .sort((a, b) => (Number.isFinite(a.reference.start_idx) && Number.isFinite(b.reference.start_idx)
        ? a.reference.start_idx - b.reference.start_idx
        : a.order - b.order))
      .flatMap(({ reference }) => genuiObjects(reference.matched_text).map(pick).filter(Boolean));
  }

  // A Markdown link to a sandbox file: "[x](sandbox:/mnt/data/a.csv)", with
  // balanced parentheses in the path ("report(1).csv"), or in angle brackets
  // (a path with spaces), and an optional link title.
  const SANDBOX_LINK = /\]\(\s*(?:<(sandbox:[^>\n]+)>|(sandbox:(?:[^\s()<>]|\([^\s()<>]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)/g;

  // Files a reply made in ChatGPT's sandbox and linked ("sandbox:/mnt/data/
  // name.csv"), one per path and message, in reply order.
  function chatGptSandboxFiles(data) {
    const files = [];
    for (const message of chatGptBranch(data)) {
      if (!message.author || message.author.role !== "assistant" || typeof message.id !== "string") continue;
      const text = withoutFencedCode(chatGptText(message));
      const seen = new Set();
      for (const match of text.matchAll(SANDBOX_LINK)) {
        let path = (match[1] || match[2]).slice("sandbox:".length);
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
  // one entry per map, in reply order.
  function chatGptMaps(data) {
    const maps = [];
    for (const message of chatGptBranch(data)) {
      if (!message.author || message.author.role !== "assistant" || typeof message.id !== "string") continue;
      const widgets = chatGptWidgets(message, (value) => {
        const widget = value && typeof value === "object" && (value.map_widget_v2 || value.map_widget);
        return widget && Array.isArray(widget.points) ? widget : null;
      });
      for (const widget of widgets) {
        maps.push({
          messageId: message.id,
          points: widget.points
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

  // The sources a reply cites in ChatGPT's component layout (live 2026-12),
  // one entry per citation, in reply order. The page shows each as a chip with
  // the first source's name and a count of the others, but no address. The text
  // says where: <Cite ref="turn1search2"/> or <Cite refs={["turn1search2",
  // "turn1search4"]}/>. The message's component results hold the sources, once
  // for citations that name the same ones. Code is not left out: a tag counts
  // only when it names the sources of such a result, which an example does not.
  const CITE_TAG = /<Cite\s((?:[^<>"']|"[^"\n]*"|'[^'\n]*')*)>/g;

  // A source lists its references as { turn_index: 1, ref_type: "search",
  // ref_index: 2 } for "turn1search2".
  function citedRef(ref) {
    return ref && typeof ref === "object" ? `turn${ref.turn_index}${ref.ref_type}${ref.ref_index}` : ref;
  }

  function chatGptCitations(data) {
    const citations = [];
    for (const message of chatGptBranch(data)) {
      if (!message.author || message.author.role !== "assistant" || typeof message.id !== "string") continue;
      const layout = message.metadata && message.metadata.model_dil_v2;
      const genui = layout && layout.appData && layout.appData.opGenui;
      const results = genui && genui.componentResults;
      if (!results || typeof results !== "object") continue;
      const entries = Object.values(results)
        .filter((result) => result && result.componentName === "Cite" && result.state && Array.isArray(result.state.items))
        .map((result) => result.state.items.filter((item) => item && typeof item === "object"))
        .filter((items) => items.length > 0)
        .map((items) => ({ items, refs: items.map((item) => new Set([item.ref_id, ...(Array.isArray(item.refs) ? item.refs : []).map(citedRef)])) }));
      for (const [, attributes] of chatGptText(message).matchAll(CITE_TAG)) {
        const named = /(?:^|\s)refs?\s*=\s*(\{[^{}]*\}|"[^"]*"|'[^']*')/.exec(attributes);
        const refs = named ? [...named[1].matchAll(/"([^"]+)"|'([^']+)'/g)].map((match) => match[1] || match[2]) : [];
        // The entry whose sources are the ones named: each of them, and no
        // other. (Two references to one page may share a source.) The same
        // sources in another order are another entry: the first one counts.
        const matching = refs.length === 0 ? [] : entries.filter((candidate) =>
          candidate.refs.every((own) => refs.some((ref) => own.has(ref))) &&
          refs.every((ref) => candidate.refs.some((own) => own.has(ref))));
        const entry = matching.find((candidate) => candidate.refs[0].has(refs[0])) || (matching.length === 1 ? matching[0] : null);
        if (!entry) continue;
        const [first] = entry.items;
        citations.push({
          messageId: message.id,
          name: String(first.source_label || first.source_name || ""),
          more: entry.items.length - 1,
          url: typeof first.url === "string" && /^https?:\/\//i.test(first.url) ? first.url : "",
        });
      }
    }
    return citations;
  }

  // ---------------------------------------------------------------- Claude

  // The messages of the branch the page shows (current_leaf_message_uuid up
  // to the root), oldest first. Without a usable leaf, all messages in index
  // order, but only for a conversation that never branched (an edited prompt
  // or a regenerated answer): otherwise which revision the page shows is
  // unknown, and nothing is followed (as in src/visual-replay.js).
  function claudeBranch(data) {
    const messages = data && Array.isArray(data.chat_messages)
      ? data.chat_messages.filter((message) => message && typeof message === "object")
      : [];
    const byId = new Map(messages.filter((message) => message.uuid).map((message) => [message.uuid, message]));
    const leaf = data && data.current_leaf_message_uuid;
    if (leaf && byId.has(leaf)) {
      const branch = [];
      const seen = new Set();
      for (let id = leaf; id && byId.has(id) && !seen.has(id); id = byId.get(id).parent_message_uuid) {
        seen.add(id);
        branch.unshift(byId.get(id));
      }
      return branch;
    }
    const children = new Map();
    for (const message of messages) {
      const parent = String(message.parent_message_uuid || "");
      children.set(parent, (children.get(parent) || 0) + 1);
    }
    if ([...children.values()].some((count) => count > 1)) return [];
    return [...messages].sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
  }

  const WRITE_TOOLS = new Set(["Write", "create_file"]);
  const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "str_replace", "str_replace_based_edit_tool"]);
  const SHELL_TOOL = /(?:^|_)bash(?:_tool)?$/i;
  // A shell command that may write a file it names.
  // (A copy the export does not follow, such as several files into a folder,
  // counts too.)
  // (A command's own redirections are read apart; ">" counts in the text of
  // a here-document, which a shell may run.)
  const SHELL_WRITES = /\bsed\s(?:[^|;&\n]*\s)?(?:-[A-Za-z]*i|--in-place)|\bperl\s+-[A-Za-z]*i|\btee\b|\btruncate\b|\brm\b|\bcp\b|\bmv\b|\brsync\b|\bpython3?\b|\bnode\b|\bpandoc\b|\bsoffice\b|\blibreoffice\b/;
  const REDIRECTS = /[^<]>/;

  // A check that only reads the file it names ("node --check app.js",
  // "python3 -m json.tool data.json", its output thrown away).
  const READ_ONLY_CHECK = /^\s*(?:node\s+(?:--check|-c)|python3?\s+-m\s+(?:py_compile|json\.tool|tabnanny))\s+(?:"[^"]+"|'[^']+'|[^\s"'<>|;&]+)(?:\s+(?:[12]?>\s*\/dev\/null|[12]>&[12]))*\s*$/;
  // A file named in code only as what a call reads is not written there:
  // open('page.html') or open('page.html', 'r'), Path('a.md').read_text(),
  // fs.readFileSync('a.md'), pd.read_csv('a.csv'). (Not a folder's listing:
  // the code may write the files it lists.)
  const READ_CALLS = new RegExp([
    /\bopen\(\s*(["'])[^"'\n]+\1\s*(?:,\s*(?:mode\s*=\s*)?(["'])r[bt]?\2\s*)?(?:,\s*encoding\s*=\s*(["'])[^"'\n]*\3\s*)?\)/.source,
    /\bPath\(\s*(["'])[^"'\n]+\4\s*\)\s*\.\s*(?:read_text|read_bytes|exists|is_file|is_dir|stat)\(/.source,
    /\b(?:readFileSync|existsSync|statSync|read_csv|read_json|read_excel|read_table|read_parquet|exists|isfile|isdir|getsize)\(\s*(["'])[^"'\n]+\5/.source,
  ].join("|"), "g");

  // A shell command with the text inside its quotes blanked out (the same
  // length, the quotes kept): what is left are the shell's own operators.
  function maskQuotes(text) {
    return String(text).replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (quoted) => `${quoted[0]}${"_".repeat(quoted.length - 2)}${quoted[quoted.length - 1]}`);
  }

  // A shell command's parts, in order: split at "&&", "||", ";" (outside
  // quotes) and line ends, except that a here-document's lines ("python3 -
  // <<'EOF'" and the lines up to EOF) go with the command that reads it.
  // Each part comes with the separator before it ("\n" for the first and
  // after a line end). Comments ("cd /tmp # scratch") are left out.
  function shellSegments(command) {
    const lines = String(command).split(/\r?\n/);
    const segments = [];
    // (Not a here-string: grep -q x <<<"text"; not in quotes: "1 << n".)
    const HEREDOC = /(?<!<)<<-?\s*\\?(["']?)([A-Za-z_][\w-]*)\1/g;
    const heredocIn = (line) => {
      const masked = maskQuotes(line);
      return [...line.matchAll(HEREDOC)].find((found) => masked[found.index] === "<") || null;
    };
    // A comment starts at a "#" that begins a word, outside quotes.
    const uncomment = (line) => {
      const found = /(?:^|\s)#/.exec(maskQuotes(line));
      return found ? line.slice(0, found.index) : line;
    };
    // The quote a line leaves open ("python3 -c '" and the code on the next
    // lines), or "".
    const openQuote = (line) => {
      let quote = "";
      for (let at = 0; at < line.length; at += 1) {
        const character = line[at];
        if (quote === "'") {
          if (character === "'") quote = "";
        } else if (character === "\\") {
          at += 1;
        } else if (quote === "\"") {
          if (character === "\"") quote = "";
        } else if (character === "'" || character === "\"") {
          quote = character;
        } else if (character === "#" && (at === 0 || /\s/.test(line[at - 1]))) {
          return ""; // a comment
        }
      }
      return quote;
    };
    let carried = "\n"; // a line that ends in "&&" or "||" goes on in the next
    for (let index = 0; index < lines.length; index += 1) {
      // A line that leaves a quote open goes on in the next, its line end
      // part of the quoted text. One that ends in an unescaped backslash
      // goes on too (the shell drops the backslash and the line end, nothing
      // else); so does one that ends in a pipe.
      let line = lines[index];
      while (index + 1 < lines.length) {
        if (openQuote(line)) {
          index += 1;
          line = `${line}\n${lines[index]}`;
        } else if (/(?:^|[^\\])(?:\\\\)*\\$/.test(line)) {
          index += 1;
          line = `${line.slice(0, -1)}${lines[index]}`;
        } else if (/(?:^|[^|])\|\s*$/.test(uncomment(line))) {
          index += 1;
          line = `${uncomment(line)} ${lines[index]}`;
        } else {
          break;
        }
      }
      line = uncomment(line);
      // A blank or comment-only line ends nothing ("grep -q x &&", a
      // comment, then the command the "&&" waits for).
      if (!line.trim()) continue;
      // It ends at a line that is its delimiter exactly ("<<-": after tabs);
      // an indented one is text ("    EOF" in a guide's example).
      const heredoc = heredocIn(line);
      const tabs = heredoc !== null && heredoc[0].startsWith("<<-");
      const body = [];
      while (heredoc && index + 1 < lines.length) {
        index += 1;
        body.push(lines[index]);
        if ((tabs ? lines[index].replace(/^\t+/, "") : lines[index]) === heredoc[2]) break;
      }
      const parts = [];
      let from = 0;
      for (const found of maskQuotes(line).matchAll(/&&|\|\||;/g)) {
        parts.push(line.slice(from, found.index), found[0]);
        from = found.index + found[0].length;
      }
      parts.push(line.slice(from));
      for (let at = 0; at < parts.length; at += 2) {
        const after = at > 0 ? parts[at - 1] : carried;
        if (at === parts.length - 1 && at > 0 && !parts[at].trim() && parts[at - 1] !== ";") {
          carried = parts[at - 1];
          break;
        }
        carried = "\n";
        const reads = body.length > 0 && heredocIn(parts[at]) !== null;
        segments.push({ text: reads ? [parts[at], ...body].join("\n") : parts[at], after });
      }
    }
    return segments;
  }

  // An absolute path without "." and ".." parts (null when it climbs past /).
  function normalizePath(path) {
    const parts = [];
    for (const part of String(path).split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (parts.length === 0) return null;
        parts.pop();
        continue;
      }
      parts.push(part);
    }
    return `/${parts.join("/")}`;
  }

  // A command names a file by its path, or by its name alone (after a "cd",
  // or joined in a script: os.path.join(folder, "notes.md")).
  function mentionsFile(text, path) {
    if (text.includes(path)) return true;
    const name = baseName(path);
    if (!name) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[\\s/'"\`=(,])${escaped}(?=$|[\\s'"\`),;])`).test(text);
  }

  // The files and artifacts each reply made, as versions:
  // { messageId, turnKey, kind: "file" | "page" | "document", id, name, title,
  //   language, text } where turnKey is the prompt's id (the page's
  // data-turn-key) and id the artifact's id (the card's address) or the file's
  // path. A file has a version for each time a reply presented it (a card
  // each, in order); an artifact one per reply, as the reply left it. A
  // version whose content could not be followed has text null.
  function claudeVersions(data) {
    // The text a file may have been given (a here-document or a copy that
    // may not have run, or the text it had before a command that may have
    // changed it), by its path (or relative name, as in nearby below): only
    // read as the text of a script run by that name, for what it may write.
    const possible = new Map();
    const joined = (before, after) => [before, after].filter((text) => typeof text === "string").join("\n") || null;
    // Known texts. A file that becomes unknown may still have its last known
    // text ("if [ ! -f x.py ]; then cat > x.py ...; fi", a folder listed), so
    // that text goes to possible; replace() is for a file surely overwritten
    // with what is not known.
    class Known extends Map {
      set(key, value) {
        if (typeof value === "string") possible.delete(key);
        else if (typeof this.get(key) === "string") possible.set(key, joined(possible.get(key), this.get(key)));
        return super.set(key, value);
      }

      replace(key, value) {
        possible.delete(key);
        return super.set(key, value);
      }
    }
    const files = new Known(); // path -> text (null: unknown)
    const pages = new Map(); // artifact id -> { files: Map(as -> text), title }
    const documents = new Map(); // node id -> document state
    const documentByArtifact = new Map(); // artifact id -> node id
    const changedUnseen = new Set(); // artifact ids a batch changed before the export could place them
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
    // The text editor's insert: the text's lines after line n (0: at the start).
    const insert = (path, line, text) => {
      const current = files.get(path);
      const at = Number(line);
      const lines = typeof current === "string" ? current.split("\n") : null;
      if (!lines || typeof text !== "string" || !Number.isInteger(at) || at < 0 || at > lines.length) {
        files.set(path, null);
        return;
      }
      files.set(path, lines.slice(0, at).concat(text.split("\n"), lines.slice(at)).join("\n"));
    };
    // A shell command: a copy or move of a file follows it ("cp a.md
    // outputs/" is how a reply often hands over a file); any other command
    // that names a known file and may write it leaves the file unknown.
    // Every known file of this name: which one a relative path meant is not
    // known.
    const forgetNamed = (path) => {
      const name = baseName(path);
      for (const known of files.keys()) {
        if (baseName(known) === name) files.set(known, null);
      }
    };
    // A file a here-document wrote under a relative name while the folder
    // was not known ("cat > finalize.py <<'PY'", no cd before it): its text
    // (null: unknown), for a script run by that name later, also in the
    // later command (each starts in the same folder).
    const nearby = new Known();
    const nearbyName = (path) => path.replace(/^(?:\.\/)+/, "");
    // (The text it has, else what it may have.)
    const scriptText = (text, key) => (typeof text === "string" ? text : possible.has(key) ? possible.get(key) : null);
    let nesting = 0; // shell scripts a command runs, inside one another
    // failed: the command ended in an error, so any of its parts may not
    // have run. startIn: the folder it starts in, when known (a shell
    // script's is the one of the command that ran it).
    const shell = (command, failed = false, startIn = null) => {
      if (typeof command !== "string") return;
      // A shell word ("Sales\ Summary.md", "a b", out/"Sales Summary.md"),
      // and the name it stands for.
      const WORD = /(?:"[^"]*"|'[^']*'|\\.|[^\s"'\\])+/g;
      const unquote = (value) => value.replace(/"([^"]*)"|'([^']*)'|\\([\s\S])/g,
        (_all, double, single, escaped) => (double !== undefined ? double : single !== undefined ? single : escaped));
      const forgetAll = () => {
        for (const known of files.keys()) files.set(known, null);
      };
      // The folder a "cd" in this command went to, when it is known; a
      // relative path is resolved against it.
      let cwd = startIn;
      const where = (path) => (path.startsWith("/") ? normalizePath(path) : cwd ? normalizePath(`${cwd}/${path}`) : null);
      // The folder a cd may have gone to, also one that may not have run:
      // where code may read a folder ("Path('.')"), to find what it may write.
      let guess = startIn;
      const near = (path) => (path.startsWith("/") ? normalizePath(path) : cwd || guess ? normalizePath(`${cwd || guess}/${path}`) : null);
      // Several files ("*.md", "$DIR/x", a folder): which ones a copy wrote
      // is not known, so every known file in the folder it copied into is
      // unknown (all of them when that folder is not known).
      const expands = /[*?[\]{}$`~]/;
      // A folder the export knows files in.
      const holdsFiles = (folder) => folder !== null && [...files.keys()].some((known) => known.startsWith(`${folder.replace(/\/$/, "")}/`));
      const forgetIn = (path) => {
        const folder = expands.test(path) ? null : where(path.replace(/\/+\.?$/, "") || "/");
        for (const known of files.keys()) {
          if (folder === null || known === folder || known.startsWith(`${folder.replace(/\/$/, "")}/`)) files.set(known, null);
        }
      };
      // A redirection writes a file; when its name is not known ("$LOG"),
      // it may be any file. (One that surely ran left nothing of the text the
      // file had.)
      const redirected = (path, maybe) => {
        if (/[*?[\]{}$`]/.test(path)) {
          forgetAll();
          return;
        }
        const at = path.startsWith("~") ? null : where(path);
        const known = maybe ? "set" : "replace";
        if (at === null) {
          forgetNamed(path);
          if (!path.startsWith("~")) nearby[known](nearbyName(path), null);
        } else if (files.has(at)) {
          files[known](at, null);
        }
      };
      // A command without its redirections, also one written against a word
      // ("a.md>/dev/null"), and the files they write. Only outside quotes:
      // node -e "list.forEach(x => { ... })" redirects nothing.
      const strip = (stage) => {
        const masked = maskQuotes(stage);
        let bare = "";
        let last = 0;
        const targets = [];
        const appends = []; // (">>" keeps the text the file had)
        for (const found of masked.matchAll(/(?:(?<!\S)[12&])?(?:>>?|>\|)\s*((?:"[^"]*"|'[^']*'|\\.|[^\s"'\\&|;<>])+)|(?<!\S)[12]>&[12]|(?<!<)<(?![<(])\s*((?:"[^"]*"|'[^']*'|\\.|[^\s"'\\&|;<>])+)/g)) {
          bare += `${stage.slice(last, found.index)} `;
          last = found.index + found[0].length;
          if (found[1] === undefined) continue;
          targets.push(unquote(stage.slice(last - found[1].length, last)));
          appends.push(found[0].includes(">>"));
        }
        return { bare: bare + stage.slice(last), targets, appends };
      };
      // One command of a part (of a pipeline, "cp -v a b | tee log"): a cd, an
      // rsync or a copy it can follow. False for any other command. The files
      // its redirections write are unknown.
      const follow = (stage, maybe, piped) => {
        const { bare, targets, appends } = strip(stage);
        targets.forEach((target, at) => redirected(target, maybe || appends[at]));
        // (Also after assignments: LC_ALL=C cp ...)
        const command = /^\s*(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\\.|[^\s"'\\])*\s+)*(cd|rsync|tee|cp|mv)(?=\s|$)/.exec(bare);
        if (!command) return false;
        const words = (bare.slice(command[0].length).match(WORD) || []);
        if (command[1] === "cd") {
          // A cd that may not run (or runs in a pipeline's own shell) leaves
          // the folder unknown.
          const to = words.length === 1 ? unquote(words[0]) : "";
          const plain = to && !/^[~-]/.test(to) && !expands.test(to);
          if (plain && near(to) !== null) guess = near(to);
          cwd = !maybe && !piped && plain ? where(to) : null;
          return true;
        }
        if (command[1] === "rsync") {
          if (words.length > 0) forgetIn(unquote(words[words.length - 1]));
          return true;
        }
        if (command[1] === "tee") {
          // tee writes the files it names, as a redirection does.
          for (const word of words) {
            if (!word.startsWith("-")) redirected(unquote(word), maybe);
          }
          return true;
        }
        const options = words.filter((word) => word.startsWith("-"));
        const operands = words.filter((word) => !word.startsWith("-")).map(unquote);
        const flags = options.join("").replace(/-/g, "");
        // An option whose effect is not known (-t DIR, --target-directory)
        // may send the files anywhere.
        if (/[^rRafpvTnui]/.test(flags)) {
          forgetAll();
          return true;
        }
        if (operands.length < 2) return true;
        let target = operands[operands.length - 1];
        const sources = operands.slice(0, -1);
        const source = sources[0];
        // A recursive copy of anything but a file the export knows may copy a
        // folder (also one named like a file: "site.v2"). So may a move of a
        // folder the export knows files in, or of a name without an extension
        // that is not a file it knows ("mv /tmp/site outputs/").
        const folderCopy = sources.some((path) => /\/\.?$/.test(path) || (!files.has(where(path)) && (/[rRa]/.test(flags) ||
          (command[1] === "mv" && (holdsFiles(where(path)) || !/\.[A-Za-z0-9]{1,8}$/.test(baseName(path)))))));
        if (sources.length > 1 || sources.some((path) => expands.test(path)) || expands.test(target) || folderCopy) {
          forgetIn(target);
          // A move takes them from their folders.
          if (command[1] === "mv") {
            for (const path of sources) forgetIn(path.includes("/") ? path.replace(/\/[^/]*$/, "") || "/" : ".");
          }
          return true;
        }
        // A target without a file name is the folder the file goes into,
        // unless it is a file the export knows (LICENSE, Makefile); so are
        // "." and ".." and a folder the export knows files in.
        const named = where(target);
        const knownFolder = holdsFiles(named);
        if (target.endsWith("/") || /(?:^|\/)\.\.?$/.test(target) || knownFolder || (!(named !== null && files.has(named)) &&
          /\.[A-Za-z0-9]{1,8}$/.test(baseName(source)) && !/\.[A-Za-z0-9]{1,8}$/.test(baseName(target)))) {
          target = `${target.replace(/\/+$/, "")}/${baseName(source)}`;
        }
        const from = where(source);
        const to = where(target);
        // (What it copied, as a script that may run under the new name:
        // "cp /tmp/revised.sh publish.sh && bash publish.sh", also a script
        // a here-document wrote by a relative name: "cp finalize.py
        // outputs/".)
        const sourceKey = !/^[~/]/.test(source) ? nearbyName(source) : null;
        const copied = from !== null && (typeof files.get(from) === "string" || possible.has(from)) ? scriptText(files.get(from), from)
          : sourceKey !== null ? scriptText(nearby.get(sourceKey), sourceKey) : null;
        if (command[1] === "mv" && from === null) {
          forgetNamed(source);
          if (sourceKey !== null) {
            if (maybe) nearby.set(sourceKey, null);
            else nearby.replace(sourceKey, null);
          }
        }
        if (to === null) {
          forgetNamed(target);
          if (!/^[~/]/.test(target)) {
            const key = nearbyName(target);
            nearby.set(key, null);
            possible.set(key, maybe ? joined(possible.get(key), copied) : copied);
          }
          return true;
        }
        // Flags whose effect is known (recursive, archive, force, verbose,
        // keep attributes); with another (-n keeps an existing target, -u
        // may skip, -i asks) the target is unknown.
        if (!maybe && /^[rRafpvT]*$/.test(flags)) {
          files.replace(to, from !== null && files.has(from) ? files.get(from) : null);
          if (typeof files.get(to) !== "string" && copied !== null) possible.set(to, copied);
          if (command[1] === "mv" && from !== null && from !== to) {
            files.delete(from);
            possible.delete(from);
          }
        } else {
          files.set(to, null);
          possible.set(to, joined(possible.get(to), copied));
          if (command[1] === "mv" && from !== null && from !== to && files.has(from)) files.set(from, null);
        }
        return true;
      };
      // A command that, as used here, does not fail: a part after it with
      // "&&" runs. After any other command (python3 check.py, test, grep,
      // also LC_ALL=C grep) it may not. Assignments alone do not fail.
      // (Not ls, which a reply also uses to test that a file is there.)
      const SURE = /^\s*(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\\.|[^\s"'\\])*(?:\s+|$))*(?:(?:cd|mkdir|cp|mv|rsync|echo|printf|cat|touch|chmod|pwd|true|sleep|wc|head|tail|sort|tee|export|set|date|basename|dirname)(?=\s|$)|$)/;
      // The text of a script the command runs ("python3 finalize.py", "bash
      // build.sh", "./build.sh") when the export knows it: the files it names
      // may be written too. (Code given in the command, "python3 -c '...'",
      // names no file the export knows.) A relative name in a folder that is
      // not known may be the one a here-document wrote there, else any known
      // script of that name. With the word that names it, and whether it is
      // a shell script: { word, text, shell }.
      const scriptOf = (bare) => {
        const run = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:(python3?|node|bash|sh|zsh|perl|ruby|Rscript)\s+(?:-\S+\s+)*|(?=\.{0,2}\/))((?:"[^"]*"|'[^']*'|\\.|[^\s"'\\])+)/.exec(bare);
        if (!run) return null;
        const word = { from: run.index + run[0].length - run[2].length, to: run.index + run[0].length };
        const name = unquote(run[2]);
        const found = (text) => (typeof text !== "string" ? null : {
          word, text, shell: run[1] ? /^(?:bash|sh|zsh)$/.test(run[1]) : /\.(?:ba|z)?sh$/.test(name) || /^#![^\n]*\b(?:ba|z)?sh\b/.test(text),
        });
        // (The text it has, else what it may have been given.)
        const at = where(name);
        if (at !== null) return found(scriptText(files.get(at), at));
        if (nearby.has(nearbyName(name))) return found(scriptText(nearby.get(nearbyName(name)), nearbyName(name)));
        const texts = [...files, ...nearby].filter(([path, text]) => typeof text === "string" && path.endsWith(`/${nearbyName(name)}`));
        return texts.length > 0 ? found(texts.map(([, text]) => text).join("\n")) : null;
      };
      // A here-document written to a file ("cat > notes.md <<'EOF'"): where
      // and what (null when the shell may change the text: $, ` or \ in it,
      // with a delimiter that is not quoted).
      const hereFile = (head, body) => {
        const marker = /(?<!<)<<(-?)\s*(\\?)(["']?)([A-Za-z_][\w-]*)\3/.exec(head);
        if (!marker || body.length === 0) return null;
        const last = body[body.length - 1];
        if ((marker[1] ? last.replace(/^\t+/, "") : last) !== marker[4]) return null;
        const { bare, targets } = strip(head.replace(marker[0], " "));
        if (targets.length !== 1 || !/^\s*cat\s*$/.test(bare) || /^\s*cat\s*>>/.test(head.replace(marker[0], " "))) return null;
        const lines = body.slice(0, -1).map((line) => (marker[1] ? line.replace(/^\t+/, "") : line));
        const text = lines.length > 0 ? `${lines.join("\n")}\n` : "";
        const literal = Boolean(marker[2] || marker[3]) || !/[$`\\]/.test(text);
        return { name: targets[0], at: targets[0].startsWith("~") ? null : where(targets[0]), text: literal ? text : null };
      };
      // A name pattern in a command ("*.md", "out/report-?.csv") as a test of
      // a known file: its name matches, in the folder the pattern is for (any
      // folder when that is not known).
      const patternOf = (word) => {
        const name = word.replace(/^.*\//, "");
        const dir = word.slice(0, word.length - name.length).replace(/\/+$/, "");
        const folder = word.includes("/") ? (expands.test(dir) ? null : where(dir || "/")) : cwd;
        let test = /(?:)/; // any name
        try {
          test = new RegExp(`^${name.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\[!/g, "[^")}$`);
        } catch (_error) {
          // (an unusual pattern: any name)
        }
        return (path) => test.test(baseName(path)) && (folder === null || path.startsWith(`${folder.replace(/\/$/, "")}/`));
      };
      // A part may not run: inside if, for, while, until or case, inside a
      // function or a { } group (a function never called, a group after
      // "||"), after "||", after "&&" behind a command that may fail, or in a
      // command that failed. A copy there leaves its target unknown.
      let depth = 0;
      let braces = 0;
      let unsure = false;
      let exited = false; // after an exit (one that may run, or in a function), nothing surely runs
      for (const part of shellSegments(command)) {
        // The command after shell keywords ("if node --check a.js", "then cp
        // a b"), a function's name ("publish() {") and braces.
        let segment = part.text;
        for (let keyword; (keyword = /^\s*(?:(if|elif|while|until|for|case|then|else|do|fi|done|esac|!)(?=\s|$)|([{}])(?=\s|$|[;&|<>)])|(?:function\s+[^\s(){}]+(?:\s*\(\s*\))?|[A-Za-z_][\w.:-]*\s*\(\s*\))(?=\s*(?:\{|$)))/.exec(segment));) {
          if (/^(?:if|while|until|for|case)$/.test(keyword[1] || "")) depth += 1;
          if (/^(?:fi|done|esac)$/.test(keyword[1] || "")) depth = Math.max(0, depth - 1);
          if (keyword[2] === "{") {
            depth += 1;
            braces += 1;
          } else if (keyword[2] === "}" && braces > 0) {
            depth = Math.max(0, depth - 1);
            braces -= 1;
          }
          segment = segment.slice(keyword[0].length);
        }
        // An exit, also in a case's branch ("preview) exit 0 ;;") or after a
        // word ("echo done; exit"): what follows may not run.
        const masked = maskQuotes(segment);
        const exits = /(?:^|[\s;&|(){}])exit(?=[\s;)]|$)/.test(masked.includes("\n") ? masked.slice(0, masked.indexOf("\n")) : masked);
        if (/^\s*exit(?=\s|$)/.test(segment)) {
          exited = true;
          continue;
        }
        const maybe = failed || exited || depth > 0 || part.after === "||" || (part.after === "&&" && unsure);
        if (exits) exited = true;
        // A pipeline's commands are split at a "|" outside quotes; with set -o
        // pipefail any of them decides its result. A here-document's lines
        // are its text, not commands (a line end in quotes is the command's).
        const cut = maskQuotes(segment).indexOf("\n");
        const head = cut < 0 ? segment : segment.slice(0, cut);
        const body = cut < 0 ? [] : segment.slice(cut + 1).split("\n");
        const stages = [];
        let from = 0;
        for (const found of maskQuotes(head).matchAll(/\|/g)) {
          stages.push(head.slice(from, found.index));
          from = found.index + 1;
        }
        stages.push(head.slice(from));
        // (A command substitution may fail: RESULT=$(./validate.sh), also in
        // double quotes; in single quotes it is text.)
        unsure = maybe || !stages.every((stage) => SURE.test(stage) &&
          !/\$\(|`/.test(stage.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (quoted) => (quoted[0] === "'" ? "" : quoted))));
        const others = stages.filter((stage) => !follow(stage, maybe, stages.length > 1)).map((stage) => strip(stage).bare);
        // A file written from a here-document has its text (it runs nothing
        // else); one that may not have been written stays unknown.
        const written = stages.length === 1 ? hereFile(head, body) : null;
        if (written && written.text !== null) {
          const key = written.at !== null ? written.at : !/^[~/]/.test(written.name) ? nearbyName(written.name) : null;
          if (!maybe && written.at !== null) files.set(written.at, written.text);
          else if (!maybe && key !== null) nearby.set(key, written.text);
          // (One that may not have been written may still be run.)
          else if (key !== null) possible.set(key, joined(possible.get(key), written.text));
          continue;
        }
        if (others.length === 0 && body.length === 0) continue;
        // Any other command that names a known file (itself or in a script
        // it runs) and may write it.
        const commands = others.join("|");
        const rest = [commands, ...body].join("\n");
        if (READ_ONLY_CHECK.test(rest)) continue;
        const runs = others.map(scriptOf);
        // A shell script's commands are read as the command's own, in its
        // folder ("cp -r /tmp/build/. outputs/" in publish.sh), but only for
        // what they may write: whether each runs is not known (bash -n, an
        // exit before it, a function never called), so none gives a file
        // its text.
        const inner = nesting < 3;
        for (const run of runs) {
          if (!run || !run.shell || !inner) continue;
          nesting += 1;
          try {
            shell(run.text, true, cwd);
          } finally {
            nesting -= 1;
          }
        }
        const scripts = runs.filter((run) => run !== null && !(run.shell && inner)).map((run) => run.text);
        if (scripts.length === 0 && !SHELL_WRITES.test(rest) && !REDIRECTS.test(body.join("\n"))) continue;
        // (The script a command runs is only read there: "python3
        // /tmp/finalize.py" leaves it known for the next run.)
        const ran = [others.map((stage, at) => (runs[at] ? `${stage.slice(0, runs[at].word.from)} ${stage.slice(runs[at].word.to)}` : stage)).join("|"), ...body].join("\n");
        // A variable may name any file ("$f", "${OUT}"; not in single quotes);
        // a pattern ("*.md") any file whose name it matches.
        if (/\$(?:\{|[A-Za-z_@*#?\d])/.test(commands.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (quoted) => (quoted[0] === "'" ? "" : quoted)))) {
          forgetAll();
          continue;
        }
        const patterns = (maskQuotes(commands).match(/[^\s|;&<>()]*[*?[][^\s|;&<>()]*/g) || [])
          .filter((word) => !/^\[\[?$/.test(word)).map(patternOf);
        // (A name with an escaped space, "Sales\ Summary.md", as the shell
        // reads it too. A name only read in code does not count.)
        const scanned = [ran, ran.replace(/\\([^\r\n])/g, "$1"), ...scripts].join("\n").replace(READ_CALLS, " ");
        // A folder the command names, any file in it ("rm -rf outputs/site");
        // also one named in its code ("copytree('/tmp/build',
        // '/mnt/user-data/outputs')", 'outputs' after a cd, a path built in
        // it: f"/out/{name}", a pattern: glob('/out/*.md'), '*.md' in the
        // folder). ("." alone is not taken for one, "'.'.join", except as
        // what a listing or a walk reads: os.listdir('.'), Path('.').)
        const named = (commands.match(WORD) || []).filter((word) => !word.startsWith("-")).map(unquote);
        for (const found of scanned.matchAll(/(["'`])([^"'`\n]+)\1/g)) {
          const value = found[2];
          if (!/\w/.test(value) || value.startsWith("//") || (!value.startsWith("/") && !cwd && !guess)) continue;
          const at = value.search(/[{%$*?[]/);
          let path = at < 0 ? value : value.slice(0, value.lastIndexOf("/", at) + 1);
          if (!path && /^\S*\*\S*\.\w{1,8}$/.test(value)) path = ".";
          if (path && path !== "/") named.push(path);
        }
        if (/\b(?:listdir|scandir|walk|readdirSync|readdir|Path|glob|iglob)\(\s*(?:(["'])\.\/?\1|\))|\b(?:getcwd|Path\.cwd|process\.cwd)\(/.test(scanned) ||
          /\b(?:glob|iglob|rglob)\(\s*(["'])[*?/]+\1/.test(scanned)) named.push(".");
        // (Against the folder a cd may have gone to too.)
        const folders = named.flatMap((word) => [where(word), near(word)]).filter(holdsFiles).map((folder) => folder.replace(/\/$/, ""));
        for (const path of files.keys()) {
          if (mentionsFile(scanned, path) || patterns.some((matches) => matches(path)) ||
            folders.some((folder) => path.startsWith(`${folder}/`))) files.set(path, null);
        }
        for (const name of nearby.keys()) {
          if (mentionsFile(scanned, name)) nearby.set(name, null);
        }
      }
    };

    for (const message of claudeBranch(data)) {
      if (!message || message.sender !== "assistant") continue;
      const uses = new Map();
      const touched = new Map(); // artifact key -> () => version
      const own = []; // this reply's versions, in order
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_use" && typeof block.id === "string") {
          uses.set(block.id, block);
          continue;
        }
        if (block.type !== "tool_result") continue;
        const use = uses.get(block.tool_use_id);
        if (!use || !use.input || typeof use.input !== "object") continue;
        const input = use.input;
        const name = String(use.name || "");
        if (block.is_error) {
          // A shell command that failed may have run some of its parts.
          if (SHELL_TOOL.test(name)) shell(input.command, true);
          continue;
        }
        const path = String(input.file_path || input.path || "");
        if (WRITE_TOOLS.has(name)) {
          write(path, typeof input.content === "string" ? input.content : input.file_text);
        } else if (EDIT_TOOLS.has(name)) {
          const command = input.command;
          if (command === undefined && Array.isArray(input.edits)) {
            for (const change of input.edits) {
              edit(path, change && change.old_string, change && change.new_string, Boolean(change && change.replace_all));
            }
          } else if (command === undefined || command === "str_replace") {
            edit(path, input.old_string !== undefined ? input.old_string : input.old_str,
              input.new_string !== undefined ? input.new_string : input.new_str, Boolean(input.replace_all));
          } else if (command === "create") {
            write(path, input.file_text);
          } else if (command === "insert") {
            insert(path, input.insert_line, input.insert_text !== undefined ? input.insert_text : input.new_str);
          } else if (command !== "view") {
            // undo_edit, or a command this module does not know.
            files.set(path, null);
          }
        } else if (SHELL_TOOL.test(name)) {
          shell(input.command);
        } else if (/(?:^|__)SendUserFile$|(?:^|__)present_files$/.test(name)) {
          const sent = Array.isArray(input.files) ? input.files : Array.isArray(input.filepaths) ? input.filepaths : [];
          for (const entry of sent) {
            const shown = typeof entry === "string" ? entry : entry && (entry.path || entry.file_path);
            if (typeof shown !== "string" || !shown) continue;
            // The file as it was when the reply presented it.
            own.push({
              kind: "file", id: shown, name: baseName(shown), title: baseName(shown),
              language: fileLanguage(baseName(shown), ""), text: files.has(shown) ? files.get(shown) : null,
            });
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
            // (Its place in the artifact, also when written "./css/site.css".)
            const as = String(entry.as || baseName(entry.path || "")).replace(/^(?:\.?\/)+/, "");
            const source = typeof entry.path === "string" ? entry.path : "";
            if (entry.content === null || entry.delete === true) {
              page.files.delete(as);
            } else if (typeof entry.content === "string") {
              page.files.set(as, entry.content);
            } else if (source) {
              page.files.set(as, files.has(source) ? files.get(source) : null);
            }
          }
          pages.set(slug, page);
          touched.set(`page:${slug}`, () => {
            // Its index.html, else its only web page, with the page's own
            // stylesheets and scripts put in (the export runs the page alone).
            const htmlFiles = [...page.files.keys()].filter((as) => /\.html?$/i.test(as));
            const entry = page.files.has("index.html") ? "index.html" : htmlFiles.length === 1 ? htmlFiles[0] : "";
            const index = entry ? page.files.get(entry) : null;
            const text = typeof index === "string" ? inlinePageAssets(index, page.files, entry) : null;
            // To run, its modules' imports of its other files are linked in
            // (unreadable as text, so only for the replay).
            const runText = typeof index === "string" ? inlinePageAssets(index, page.files, entry, { linkModules: true }) : null;
            return {
              kind: "page", id: slug, name: "index.html", title: page.title, language: "html", text,
              ...(runText !== null && runText !== text ? { runText } : {}),
            };
          });
        // The connector's tools are named with a prefix ("mcp__Claude_Docs__",
        // or with the connector's source before it: "mcp__claude_ai_Claude_Docs__").
        } else if (/(?:^|_)Claude_Docs__batch$/.test(name)) {
          const result = resultJson(block);
          const container = input.container && typeof input.container === "object" ? input.container : {};
          const ops = Array.isArray(input.batch) ? input.batch : [];
          if (container.create) {
            const created = createdDocument(input, result);
            if (!created) continue;
            // Operations sent along with the creation are not followed.
            if (ops.length > 0) created.state.broken = true;
            documents.set(created.node, created.state);
            const artifact = createdArtifact(result);
            if (artifact) {
              documentByArtifact.set(artifact, created.node);
              touched.set(`document:${artifact}`, () => documentVersion(artifact, created.state));
            }
          } else if (ops.length > 0 && typeof container.id === "string") {
            // Edits sent as a batch to an existing document are not followed.
            const node = documentByArtifact.get(container.id);
            const state = node ? documents.get(node) : null;
            if (state) {
              state.broken = true;
              touched.set(`document:${container.id}`, () => documentVersion(container.id, state));
            } else {
              changedUnseen.add(container.id);
            }
          }
        } else if (/(?:^|_)Claude_Docs__update$/.test(name)) {
          const container = input.container && typeof input.container === "object" ? input.container : {};
          const artifact = typeof container.id === "string" ? container.id : "";
          const node = input.ref && typeof input.ref.id === "string" ? input.ref.id : documentByArtifact.get(artifact) || "";
          if (!artifact || !node) continue;
          documentByArtifact.set(artifact, node);
          const state = documents.get(node) || { blocks: [], broken: true, title: "" };
          documents.set(node, state);
          if (changedUnseen.has(artifact)) state.broken = true;
          applyDocumentUpdate(state, input, resultJson(block));
          touched.set(`document:${artifact}`, () => documentVersion(artifact, state));
        }
      }
      for (const version of [...own, ...[...touched.values()].map((make) => make())]) {
        versions.push({ messageId: message.uuid, turnKey: message.parent_message_uuid || "", ...version });
      }
    }
    return versions;
  }

  function documentVersion(artifact, state) {
    return {
      kind: "document", id: artifact, name: "", title: state.title, language: "markdown",
      text: state.broken ? null : documentMarkdown(state),
    };
  }

  // A script's code with the text of its strings, comments, templates and
  // regular expression literals blanked out (the same length, line ends
  // kept); a template's ${...} is code.
  function codeOnly(source) {
    const code = String(source);
    const out = code.split("");
    const blank = (from, to) => {
      for (let at = from; at < Math.min(to, out.length); at += 1) {
        if (out[at] !== "\n") out[at] = " ";
      }
    };
    // A "/" starts a regular expression after an operator, a bracket, a
    // comma or a keyword (return /x/), not after a name, a number, a
    // closing bracket or a string (a / b). (Read in the code before it as
    // blanked so far: a comment there is spaces, 1 /* m */ / 100.)
    const startsPattern = (at) => {
      let back = at - 1;
      while (back >= 0 && /\s/.test(out[back])) back -= 1;
      if (back < 0) return true;
      if (/[\w$]/.test(out[back])) {
        let start = back;
        while (start > 0 && /[\w$]/.test(out[start - 1])) start -= 1;
        return /^(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/.test(out.slice(start, back + 1).join(""));
      }
      return !/[)\]}'"`]/.test(out[back]);
    };
    // Where the pattern that starts at a "/" ends (after its closing "/"),
    // or -1 when it does not end on its line.
    const patternEnd = (at) => {
      let inClass = false;
      for (let end = at + 1; end < code.length; end += 1) {
        const character = code[end];
        if (character === "\n") return -1;
        if (character === "\\") {
          end += 1;
        } else if (inClass) {
          if (character === "]") inClass = false;
        } else if (character === "[") {
          inClass = true;
        } else if (character === "/") {
          return end + 1;
        }
      }
      return -1;
    };
    const open = []; // "`" for a template's text, else the depth of { in its ${...}
    let at = 0;
    while (at < out.length) {
      const character = code[at];
      const top = open[open.length - 1];
      if (top === "`") {
        if (character === "\\") {
          blank(at, at + 2);
          at += 2;
        } else if (character === "`") {
          open.pop();
          at += 1;
        } else if (character === "$" && code[at + 1] === "{") {
          open.push(0);
          at += 2;
        } else {
          blank(at, at + 1);
          at += 1;
        }
        continue;
      }
      if (character === "/" && (code[at + 1] === "/" || code[at + 1] === "*")) {
        const end = code[at + 1] === "/" ? code.indexOf("\n", at) : code.indexOf("*/", at + 2);
        const stop = end < 0 ? out.length : code[at + 1] === "/" ? end : end + 2;
        blank(at, stop);
        at = stop;
      } else if (character === "/" && startsPattern(at) && patternEnd(at) > 0) {
        const end = patternEnd(at);
        blank(at + 1, end - 1);
        at = end;
      } else if (character === "'" || character === "\"") {
        let end = at + 1;
        while (end < out.length && code[end] !== character && code[end] !== "\n") end += code[end] === "\\" ? 2 : 1;
        blank(at + 1, end);
        at = end + 1;
      } else if (character === "`") {
        open.push("`");
        at += 1;
      } else {
        if (typeof top === "number" && character === "{") open[open.length - 1] += 1;
        if (typeof top === "number" && character === "}") {
          if (top === 0) open.pop();
          else open[open.length - 1] -= 1;
        }
        at += 1;
      }
    }
    return out.join("");
  }

  // A page's own stylesheets and scripts (files published with it, by a
  // relative address), put into its HTML in place of the tags that load them.
  function inlinePageAssets(html, files, entry = "index.html", options = {}) {
    // An address relative to a file's folder ("docs/" for docs/index.html).
    const folderOf = (path) => (String(path || "").includes("/") ? String(path).replace(/[^/]*$/, "") : "");
    const folder = folderOf(entry);
    const resolveIn = (base, value) => {
      const parts = [];
      for (const part of `${base}${value}`.split("/")) {
        if (part === "" || part === ".") continue;
        if (part === "..") {
          if (parts.length === 0) return "";
          parts.pop();
          continue;
        }
        parts.push(part);
      }
      return parts.join("/");
    };
    const pathOf = (address, base = folder) => {
      let value = String(address || "").trim().split(/[?#]/)[0];
      if (!value || /^(?:[a-z][\w+.-]*:|\/)/i.test(value)) return "";
      // "Sales%20Summary.json" is the file "Sales Summary.json".
      try {
        value = decodeURI(value);
      } catch (_error) {
        // a "%" of its own
      }
      return resolveIn(base, value);
    };
    const local = (address) => {
      const path = pathOf(address);
      const text = path ? files.get(path) : undefined;
      return typeof text === "string" ? text : null;
    };
    // To run (options.linkModules): a module's imports of the page's other
    // files ("./chart.js") would not resolve in the saved copy, which has no
    // folder. Each such file becomes one entry of an import map, under a name
    // of its own ("cmx-file/js/chart.js"), as a data: address (a JSON or CSS
    // module keeps its type), and the imports use that name. A classic script
    // can only import("..."). As in the browser, a file imported under two
    // addresses ("./adapter.js?compact", "./adapter.js") is two modules.
    const modules = new Map(); // name -> data: address ("" while it is linked)
    const MODULE_PREFIX = "cmx-file/";
    const DATA_BUDGET = 1024 * 1024; // characters of data files a replay carries
    // Addresses as the browser compares them, as URLs: the artifact's files
    // under a made-up origin. A file's own address is its name as the browser
    // would write it ("My Charts/app.js" as My%20Charts/app.js); a module
    // loaded as "./app.js?v=2" has that address, query included.
    const urlOf = (value, base) => {
      try {
        return new URL(value, base).href;
      } catch (_error) {
        return null;
      }
    };
    const fileUrl = (path) => urlOf(String(path).replace(/[%?#]/g, encodeURIComponent), "https://cmx.invalid/");
    const pageUrl = fileUrl(entry);
    // The name a linked module goes by: its file ("Sales Summary.json" as
    // Sales%20Summary.json) and the query of its address.
    const moduleName = (path, url) => `${MODULE_PREFIX}${encodeURI(path)}${url ? (/[?#][\s\S]*$/.exec(url) || [""])[0] : ""}`;
    // Links the file at path, imported under the address url; its name.
    const addModule = (path, url) => {
      const name = moduleName(path, url);
      if (modules.has(name)) return name;
      modules.set(name, "");
      const extension = (/\.([A-Za-z0-9]+)$/.exec(path) || ["", ""])[1].toLowerCase();
      const type = extension === "json" ? "application/json" : extension === "css" ? "text/css" : "text/javascript";
      const text = files.get(path);
      const code = type === "text/javascript" ? linkImports(text, path, true, url) : text;
      modules.set(name, `data:${type};base64,${base64Utf8(code)}`);
      return name;
    };
    // The page's script elements that run: not those inside a comment
    // ("<!-- <script src=old.js></script> -->").
    const SCRIPTS_AND_COMMENTS = /<!--[\s\S]*?(?:-->|$)|<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
    const activeScripts = (text) => {
      const found = [];
      for (const match of text.matchAll(SCRIPTS_AND_COMMENTS)) {
        if (!match[0].startsWith("<!--")) found.push({ index: match.index, tag: match[0], attributes: match[1], body: match[2] });
      }
      return found;
    };
    // The first import map of the page that parses.
    const importMapIn = (text) => {
      for (const script of activeScripts(text)) {
        const type = attribute(script.attributes, "type");
        if (!type || type.value.trim().toLowerCase() !== "importmap") continue;
        try {
          const map = JSON.parse(script.body);
          if (map && typeof map === "object" && !Array.isArray(map)) return { script, map };
        } catch (_error) {
          // not a map the browser would use either
        }
      }
      return null;
    };
    // What the page's own import map makes of an import ("chart", "lib/x.js",
    // or an address such as "./chart.js" that a key written as an address
    // names) in the module whose address is fromUrl: its scopes for that
    // address first (the most specific), then its imports. In the replay the
    // page and its modules have other addresses (blob:, data:), so no scope
    // and no key written as an address applies there; the import is replaced
    // by what it maps to.
    let ownMap;
    const mapped = (specifier, fromUrl) => {
      if (ownMap === undefined) ownMap = importMapIn(String(html));
      if (!ownMap || !fromUrl || !pageUrl) return null;
      // A name matches keys that are names; an address matches keys written
      // as addresses, both as URLs: "./config.js?view=Sales%20Summary" and
      // "./config.js?view=Sales Summary" are one key (the later one counts,
      // as in the browser), "./config.js?preview" and "./config.js" two.
      const relative = /^\.{1,2}\//.test(specifier);
      const wanted = relative ? urlOf(specifier, fromUrl) : specifier;
      if (!wanted) return null;
      const comparable = (key) => {
        if (/^\.{1,2}\//.test(key) !== relative) return null;
        return relative ? urlOf(key, pageUrl) : key;
      };
      const lookUp = (table) => {
        if (!table || typeof table !== "object" || Array.isArray(table)) return null;
        let exact = null;
        let best = null; // the longest "folder/" key the import starts with
        for (const [key, value] of Object.entries(table)) {
          const at = typeof value === "string" ? comparable(key) : null;
          if (at === null) continue;
          if (at === wanted) exact = value;
          else if (key.endsWith("/") && value.endsWith("/") && wanted.startsWith(at) && (!best || at.length >= best[0].length)) best = [at, value];
        }
        if (exact !== null) return exact;
        return best ? `${best[1]}${wanted.slice(best[0].length)}` : null;
      };
      const { scopes, imports } = ownMap.map;
      // The scopes for this module, the most specific first. Of two keys
      // that are one address, only the later's table counts.
      const tables = new Map(); // address -> table
      for (const [key, table] of scopes && typeof scopes === "object" && !Array.isArray(scopes) ? Object.entries(scopes) : []) {
        if (/^(?:[a-z][\w+.-]*:|\/)/i.test(key)) continue;
        const prefix = urlOf(key, pageUrl);
        if (prefix !== null && (key.endsWith("/") ? fromUrl.startsWith(prefix) : fromUrl === prefix)) tables.set(prefix, table);
      }
      const applying = [...tables].sort((a, b) => b[0].length - a[0].length);
      for (const [, table] of applying) {
        const found = lookUp(table);
        if (found !== null) return { address: found, scoped: true };
      }
      const found = lookUp(imports);
      return found === null ? null : { address: found, scoped: false };
    };
    // fromPath: the file the code is in; fromUrl: its address when it was
    // loaded under another one ("./app.js?v=2").
    const linkImports = (code, fromPath, isModule, fromUrl) => {
      if (options.linkModules !== true) return code;
      const self = fromUrl || fileUrl(fromPath);
      // A module's own address is a data: one in the replay; the one it had
      // in the artifact makes new URL("./data.json", import.meta.url) work.
      // (In the code, not in its strings and comments:
      // console.log("import.meta.url", import.meta.url); in a template's
      // ${...} too.)
      if (isModule && self) {
        const bare = codeOnly(code);
        let linked = "";
        let last = 0;
        for (const found of bare.matchAll(/\bimport\.meta\.url\b/g)) {
          linked += `${code.slice(last, found.index)}${JSON.stringify(self)}`;
          last = found.index + found[0].length;
        }
        code = `${linked}${code.slice(last)}`;
      }
      const pattern = isModule
        ? /(\b(?:import|export)\b[^;"'`]*?\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(["'])([^"'\r\n]+)\2/g
        : /(\bimport\s*\(\s*)(["'])([^"'\r\n]+)\2/g;
      return code.replace(pattern, (match, head, quote, specifier) => {
        const relative = /^\.{1,2}\//.test(specifier);
        if (!relative && /^(?:\/|[a-z][\w+.-]*:)/i.test(specifier)) return match;
        let address = specifier;
        let base = folderOf(fromPath);
        let url = relative && self ? urlOf(specifier, self) : null;
        // What the page's import map gives it, an address relative to the
        // page. One on the web is put in, except for a name the page's
        // imports map (they still apply in the replay).
        const found = mapped(specifier, self);
        if (found !== null) {
          if (/^https?:\/\//i.test(found.address)) return found.scoped || relative ? `${head}${quote}${found.address}${quote}` : match;
          if (!/^\.{1,2}\//.test(found.address)) return match;
          address = found.address;
          base = folder;
          url = urlOf(found.address, pageUrl);
        } else if (!relative) {
          return match;
        }
        const path = pathOf(address, base);
        if (!path || typeof files.get(path) !== "string") return match;
        return `${head}${quote}${addModule(path, url)}${quote}`;
      });
    };
    // The map goes into the page's own import map (browsers before 2025 read
    // only one), else before the page's first script. The page's own map
    // may name one of its files ("chart": "./chart.js"): that becomes the
    // file's data: address too.
    const withImportMap = (page) => {
      if (options.linkModules !== true) return page;
      const scripts = activeScripts(page);
      const own = importMapIn(page);
      if (own && own.map.imports && typeof own.map.imports === "object" && !Array.isArray(own.map.imports)) {
        for (const [key, value] of Object.entries(own.map.imports)) {
          if (typeof value !== "string" || !/^\.{1,2}\//.test(value)) continue;
          const path = pathOf(value);
          if (!path || typeof files.get(path) !== "string") continue;
          own.map.imports[key] = modules.get(addModule(path, pageUrl && urlOf(value, pageUrl)));
        }
      }
      if (modules.size === 0) return page;
      const entries = {};
      for (const [name, address] of modules) entries[name] = address;
      const serialize = (map) => JSON.stringify(map).replace(/</g, "\\u003c");
      if (own) {
        own.map.imports = { ...(own.map.imports && typeof own.map.imports === "object" && !Array.isArray(own.map.imports) ? own.map.imports : {}), ...entries };
        const { index, tag, attributes } = own.script;
        return `${page.slice(0, index)}<script${attributes}>${serialize(own.map)}</script>${page.slice(index + tag.length)}`;
      }
      const map = `<script type="importmap">${serialize({ imports: entries })}</script>`;
      const first = scripts.length > 0 ? scripts[0].index : -1;
      return first < 0 ? `${map}${page}` : `${page.slice(0, first)}${map}${page.slice(first)}`;
    };
    // To run: the artifact's data files that its page or scripts name by
    // their place ("./data/sales.json", "../data/sales.json" from a page in a
    // folder, "./data/sales.json" from js/chart.js with import.meta.url, or
    // their folder: "data/" + year + ".json") are answered from the artifact
    // when the page fetches them, as the saved copy has no folder to fetch
    // them from; up to DATA_BUDGET characters of them.
    const withData = (page) => {
      if (options.linkModules !== true) return page;
      const first = activeScripts(page)[0];
      if (!first) return page;
      const scriptFiles = [...files].filter(([path, text]) => typeof text === "string" && /\.[cm]?js$/i.test(path));
      // The page's addresses are relative to the page, also in its scripts;
      // a module's own to the module.
      const sources = [[folder, [String(html), ...scriptFiles.map(([, text]) => text)].join("\n")],
        ...scriptFiles.map(([path, text]) => [folderOf(path), text])];
      const placeFrom = (dir, path) => {
        const from = dir.split("/").filter(Boolean);
        const to = path.split("/");
        let same = 0;
        while (same < from.length && same < to.length - 1 && from[same] === to[same]) same += 1;
        return `${"../".repeat(from.length - same)}${to.slice(same).join("/")}`;
      };
      const quoted = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const names = (code, place, whole) => [place, encodeURI(place)].some((spelled) =>
        new RegExp(`(?:^|[\\s"'\`(,=+])(?:\\.{1,2}/)*${quoted(spelled)}${whole ? "(?=$|[\\s\"'`?#),;+])" : ""}`).test(code));
      const found = [];
      for (const [path, text] of files) {
        if (typeof text !== "string" || path === entry || /\.(?:html?|[cm]?js|css)$/i.test(path)) continue;
        // 0: named in full; 1: its folder named; 2: a folder it is in named.
        let rank = 3;
        for (const [dir, code] of sources) {
          const place = placeFrom(dir, path);
          const folderPart = place.replace(/[^/]*$/, "");
          if (names(code, place, true)) {
            rank = 0;
            break;
          }
          // (A folder by its name: "data/" + year, or a name on its own for
          // it or a folder it is in, const DATA_DIR = './data' for
          // data/regions/us.json. "../" alone names none.)
          if (!/[^./]/.test(folderPart)) continue;
          const parts = folderPart.replace(/\/$/, "").split("/");
          const owners = parts.map((_part, at) => parts.slice(0, parts.length - at).join("/")).filter((owner) => /[^./]/.test(owner.replace(/^.*\//, "")));
          const alone = (owner) => new RegExp(`(["'\`])(?:\\.{1,2}/)*${quoted(owner)}/?\\1`).test(code);
          if (names(code, folderPart, false) || alone(owners[0])) rank = Math.min(rank, 1);
          else if (owners.slice(1).some(alone)) rank = Math.min(rank, 2);
        }
        if (rank < 3) found.push([rank, path, text]);
      }
      const data = {};
      let left = DATA_BUDGET;
      // (Among files whose folder is named, one further in first: "./data"
      // in "./data/regions" names that folder, not data/ alone.)
      const deep = (path) => path.split("/").length;
      for (const [, path, text] of found.sort((a, b) => a[0] - b[0] || (a[0] === 1 ? deep(b[1]) - deep(a[1]) : 0))) {
        if (text.length > left) continue;
        left -= text.length;
        const extension = (/\.([A-Za-z0-9]+)$/.exec(path) || ["", ""])[1].toLowerCase();
        const type = { json: "application/json", geojson: "application/geo+json", csv: "text/csv", tsv: "text/tab-separated-values", svg: "image/svg+xml", xml: "application/xml" }[extension] || "text/plain";
        data[path] = `data:${type};base64,${base64Utf8(text)}`;
      }
      if (Object.keys(data).length === 0 || !pageUrl) return page;
      // fetch("./data.json"), fetch(new URL(...)) and new Request("./data.json").
      const shim = [
        `<script>(() => { const files = ${JSON.stringify(data).replace(/</g, "\\u003c")}; const base = ${JSON.stringify(pageUrl)};`,
        "const local = (input) => { try { const raw = typeof input === \"string\" ? input : input instanceof URL ? input.href : \"\"; if (!raw) return null;",
        "const url = new URL(raw, base); const path = decodeURIComponent(url.pathname.slice(1));",
        "return url.origin === new URL(base).origin && Object.prototype.hasOwnProperty.call(files, path) ? files[path] : null; } catch (_error) { return null; } };",
        "const own = window.fetch;",
        "if (typeof own === \"function\") window.fetch = function (input, init) { const found = local(input); return found ? own.call(window, found, init) : own.apply(window, arguments); };",
        "const OwnRequest = window.Request;",
        "if (typeof OwnRequest === \"function\" && typeof Proxy === \"function\") window.Request = new Proxy(OwnRequest, { construct(target, args, newTarget) {",
        "const found = local(args[0]); return Reflect.construct(target, found ? [found, ...Array.prototype.slice.call(args, 1)] : args, newTarget); } });",
        "})();</script>",
      ].join(" ");
      return `${page.slice(0, first.index)}${shim}${page.slice(first.index)}`;
    };
    const escapeValue = (value) => String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    const later = [];
    const attribute = (tag, name) => {
      const found = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
      return found ? { whole: found[0], value: found[1] !== undefined ? found[1] : found[2] !== undefined ? found[2] : found[3] } : null;
    };
    const transform = (text) => text
      // A script written in the page: its imports are relative to the page.
      .replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (tag, attributes, body) => {
        if (!body.trim() || attribute(attributes, "src")) return tag;
        const type = attribute(attributes, "type");
        const isModule = Boolean(type) && type.value.trim().toLowerCase() === "module";
        if (type && !isModule && !/^(?:text\/javascript|application\/javascript)?$/i.test(type.value.trim())) return tag;
        const linked = linkImports(body, entry, isModule);
        return linked === body ? tag : `<script${attributes}>${linked}</script>`;
      })
      .replace(/<link\b[^>]*>/gi, (tag) => {
        const rel = attribute(tag, "rel");
        const href = attribute(tag, "href");
        if (!rel || !/(?:^|\s)stylesheet(?:\s|$)/i.test(rel.value) || !href) return tag;
        const css = local(href.value);
        if (css === null) return tag;
        // To run, the link stays (a page may switch it on and off by its id)
        // with the stylesheet as its data: address.
        if (options.linkModules === true) return tag.replace(href.whole, () => `href="data:text/css;base64,${base64Utf8(css)}"`);
        const media = attribute(tag, "media");
        return `<style${media ? ` media="${escapeValue(media.value)}"` : ""}>${css.replace(/<\/style/gi, "<\\/style")}</style>`;
      })
      .replace(/<script\b([^>]*)>\s*<\/script\s*>/gi, (tag, attributes) => {
        const src = attribute(attributes, "src");
        const source = src ? local(src.value) : null;
        if (source === null) return tag;
        let rest = attributes.replace(src.whole, "");
        // An inline script runs at once; one that was deferred (or async)
        // waited for the page, so it goes after the page instead. A module
        // script is deferred anyway.
        const isModule = /\btype\s*=\s*["']?module\b/i.test(rest);
        const url = pageUrl && urlOf(src.value.trim(), pageUrl);
        const waits = /(?:^|\s)(?:defer|async)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=\s|$)/i.test(rest);
        if (options.linkModules === true) {
          // To run: a module goes by its linked name, so a module that also
          // imports it gets the same one, run once. A deferred (or async)
          // script keeps its place among the page's others (one from the web
          // too), as a data: address.
          if (isModule) return `<script${rest.replace(/\s+$/, "")}>import ${JSON.stringify(addModule(pathOf(src.value), url))};</script>`;
          if (waits) return `<script${rest.replace(/\s+$/, "")} src="data:text/javascript;base64,${base64Utf8(linkImports(source, pathOf(src.value), false, url))}"></script>`;
        }
        const js = linkImports(source, pathOf(src.value), isModule, url);
        rest = rest.replace(/(?:^|\s)(?:defer|async)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=\s|$)/gi, " ");
        rest = rest.replace(/\s+/g, " ").replace(/\s+$/, "");
        const inline = `<script${rest}>${js.replace(/<\/script/gi, "<\\/script")}</script>`;
        if (waits && !isModule) {
          later.push(inline);
          return "";
        }
        return inline;
      });
    // Only outside comments: a commented-out script stays as written.
    const source = String(html);
    const pieces = [];
    let last = 0;
    for (const match of source.matchAll(SCRIPTS_AND_COMMENTS)) {
      if (!match[0].startsWith("<!--")) continue;
      pieces.push(transform(source.slice(last, match.index)), match[0]);
      last = match.index + match[0].length;
    }
    pieces.push(transform(source.slice(last)));
    const page = pieces.join("");
    if (later.length === 0) return withData(withImportMap(page));
    // The page's end tag: not one inside a comment or a script. (Found
    // without lowercasing the page, which can change its length: "İ".)
    let end = -1;
    for (const found of page.replace(SCRIPTS_AND_COMMENTS, (text) => " ".repeat(text.length)).matchAll(/<\/body/gi)) end = found.index;
    return withData(withImportMap(end >= 0 ? `${page.slice(0, end)}${later.join("")}${page.slice(end)}` : `${page}${later.join("")}`));
  }

  function base64Utf8(text) {
    const bytes = new TextEncoder().encode(String(text));
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
    }
    return btoa(binary);
  }

  // ------------------------------------------------- Claude Docs documents
  //
  // A document is a list of top-level blocks, each with the id the Docs
  // server gave it (from its replies' XML) and its Markdown. The creation's
  // skeleton holds <?claude block KEY?> placeholders: "pending" sections to
  // fill, a date, a mention. Edits replace, insert or delete blocks by id with
  // Markdown. Anything else (a suggestion, a table edit, an id the replies
  // never named) breaks the document: its later versions are left to the link.

  function createdDocument(input, result) {
    const create = input && input.container && input.container.create;
    const doc = create && create.doc;
    if (!doc || typeof doc.markdown !== "string") return null;
    const acks = result && Array.isArray(result.acks) ? result.acks : [];
    const ack = acks.find((entry) => entry && typeof entry.id === "string" && typeof entry.xml === "string");
    if (!ack) return null;
    const placeholders = doc.blocks && typeof doc.blocks === "object" ? doc.blocks : {};
    const state = { blocks: [], broken: false, title: typeof create.name === "string" ? create.name : "" };
    const ids = topLevelIds(ack.xml, ack.session);
    const skeleton = splitMarkdownBlocks(doc.markdown);
    // A skeleton block that is only one placeholder is that block (a pending
    // section stays empty until it is filled); the ids follow the skeleton.
    const keys = ack.keys && typeof ack.keys === "object" ? ack.keys : {};
    if (ids.length !== skeleton.length) {
      state.broken = true;
    }
    skeleton.forEach((source, index) => {
      const only = /^<\?claude block ([\w-]+)\?>$/.exec(source.trim());
      const pendingKey = only && placeholders[only[1]] && placeholders[only[1]].type === "pending" ? only[1] : "";
      let id = ids[index] || null;
      if (pendingKey && Array.isArray(keys[pendingKey]) && keys[pendingKey].length === 1) {
        id = qualifyId(String(keys[pendingKey][0]), ack.session);
      }
      state.blocks.push({ id, markdown: pendingKey ? "" : fillPlaceholders(source, placeholders) });
    });
    return { node: ack.id, state };
  }

  // The artifact a creation made (its id, as the reply's card addresses it).
  function createdArtifact(result) {
    const created = result && result.created;
    if (created && typeof created.minted === "string" && created.minted) return created.minted;
    const frame = result && result.frame;
    if (frame && typeof frame.slug === "string" && frame.slug) return frame.slug;
    return "";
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
      const first = Math.min(...positions);
      const last = Math.max(...positions);
      // A replacement covers one run of blocks; an insertion goes before or
      // after its target. Anything else is not followed.
      const contiguous = new Set(positions).size === positions.length && last - first + 1 === positions.length;
      if (content === null || (op.op === "replace" && !contiguous) ||
        (op.op === "insert" && op.side !== "before" && op.side !== "after")) {
        state.broken = true;
        break;
      }
      const texts = splitMarkdownBlocks(content);
      const ids = written[index] || [];
      // The server's reply says the op wrote no block: what it was asked to
      // write is not in the document.
      if (written[index] && ids.length === 0 && texts.length > 0) {
        state.broken = true;
        break;
      }
      const blocks = texts.map((text, at) => ({ id: ids.length === texts.length ? ids[at] : null, markdown: text }));
      if (op.op === "replace") {
        state.blocks.splice(first, last - first + 1, ...blocks);
      } else {
        state.blocks.splice(op.side === "before" ? first : last + 1, 0, ...blocks);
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

  // Top-level elements' ids per <doc> element (one per op; an op that wrote
  // nothing has an empty or self-closing <doc/>).
  function opBlocks(xml, session) {
    const out = [];
    for (const doc of String(xml || "").matchAll(/<doc\b[^>]*?(?:\/>|>([\s\S]*?)<\/doc>)/g)) {
      const ids = [];
      let depth = 0;
      for (const tag of (doc[1] || "").matchAll(/<(\/?)([a-z][\w-]*)\b([^>]*?)(\/?)>/gi)) {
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

  // Top-level Markdown blocks, as the Docs server counts them: a paragraph, a
  // heading, a list (loose or tight, one kind of marker) or a fenced code
  // block each, also when no blank line sets them apart (a list or a fence
  // may begin right after a paragraph; prose may follow a closing fence).
  function splitMarkdownBlocks(markdown) {
    const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
    const blocks = [];
    let current = [];
    let kind = ""; // "paragraph", "fence" or "list:<marker>"
    let fence = null;
    let blankBefore = false;
    const listMarker = (line) => {
      const marker = /^\s{0,3}([-*+]|\d{1,9}[.)])\s+/.exec(line);
      if (!marker) return "";
      return /\d/.test(marker[1]) ? `list:${marker[1].slice(-1)}` : `list:${marker[1]}`;
    };
    const flush = () => {
      if (current.length > 0) blocks.push(current.join("\n").replace(/\s+$/, ""));
      current = [];
      kind = "";
    };
    for (const line of lines) {
      if (fence) {
        current.push(line);
        if (closesFence(line, fence)) {
          fence = null;
          // A fence of its own ends its block; one inside a list item does not.
          if (kind === "fence") flush();
        }
        continue;
      }
      if (!line.trim()) {
        blankBefore = true;
        continue;
      }
      const opening = fenceOpening(line);
      const heading = /^ {0,3}#{1,6}(?:\s|$)/.test(line);
      const item = listMarker(line);
      const indented = /^\s{2,}\S/.test(line);
      if (kind.startsWith("list:")) {
        // A list goes on with its own kind of item and with indented lines
        // (an item's paragraphs, nested lists, code), also after a blank line
        // (which it keeps: it makes the list loose); right after an item, a
        // plain line still belongs to it.
        const continues = item === kind || indented || (!blankBefore && !item && !heading && !opening);
        if (continues) {
          if (blankBefore) current.push("");
          blankBefore = false;
          current.push(line);
          if (opening) fence = opening;
          continue;
        }
        flush();
      } else if (kind === "paragraph") {
        // Without a blank line a paragraph goes on, unless a heading, a fence
        // or a list (a bullet, or a number list from 1) begins.
        const interrupts = heading || Boolean(opening) || (item && /^\s{0,3}(?:[-*+]|1[.)])\s/.test(line));
        if (!blankBefore && !interrupts) {
          current.push(line);
          continue;
        }
        flush();
      } else {
        flush();
      }
      blankBefore = false;
      current.push(line);
      if (heading) {
        flush();
      } else if (opening) {
        kind = "fence";
        fence = opening;
      } else {
        kind = item || "paragraph";
      }
    }
    flush();
    return blocks.filter(Boolean);
  }

  return {
    __version: SITE_CONTENT_VERSION,
    chatGptSandboxFiles,
    chatGptMaps,
    chatGptCitations,
    claudeVersions,
    fileLanguage,
    isTextFile,
    nameKey,
    // For tests.
    __internals: { jsonAt, splitMarkdownBlocks, opBlocks, withoutFencedCode, genuiObjects, inlinePageAssets, shellSegments },
  };
});
