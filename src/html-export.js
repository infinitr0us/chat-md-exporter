// Renders a conversation extracted with target "html" (exporter-core's
// extractConversation) as one self-contained HTML page:
//
// - Replies go through markdown-it (vendor/markdown-it): the Markdown the
//   exporter writes, so every per-site fix of the Markdown export applies here too.
// - Math is MathML made by Temml (vendor/temml) from each formula's TeX source,
//   which browsers draw natively: no script, no network, and it shows in
//   previews (iOS Quick Look) that run no scripts. Temml's small stylesheet and
//   font are inlined.
// - Prompts are verbatim text, as the sites show them.
// - With Include thinking, reasoning is a collapsible "Thinking" section.
// - Inline visuals are boxes with the picture the export took of them, and,
//   where the site keeps the visual's code (src/visual-replay.js), a closed
//   "Run the interactive version" section holding a sandboxed frame.
//
// The page runs no script of its own. Without interactive versions its Content
// Security Policy allows none: it loads only images (from the web, as the
// conversation showed them) and its own inline styles and font. A frame inside
// the page inherits that policy, so a page with interactive versions allows
// scripts (and their libraries from the web) for those frames.
//
// Loaded into the tab next to the core (the libraries are globals there) and
// required by the tests in Node (the libraries are passed in).
(function attachHtmlExport(root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ChatMarkdownExporterHtml = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function createHtmlExport(root) {
  "use strict";

  // Bump whenever this file changes, like the core's CORE_VERSION: the worker
  // re-injects a tab's stale copy when this differs (src/background.js).
  const HTML_EXPORT_VERSION = 7;
  const PROMPT_EXCERPT_LENGTH = 90;
  // A file's text is also offered for download up to this size (it is then in
  // the page twice: shown, and as the download).
  const MAX_DOWNLOAD_CHARS = 1024 * 1024;
  const STORED_IMAGE = /^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+$/i;
  const STORED_FILE = /^data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=]+$/i;
  const STRICT_CSP = "default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";
  // Frames inherit the page's policy (srcdoc, data: and blob: frames alike;
  // checked in Chromium 2026-12-02), so this is what a replay may do: its own
  // scripts, libraries from the web or saved in the file (data: scripts), and
  // the blob: copy of itself its poster switches to (src/visual-replay.js).
  // A web page artifact's own JSON and CSS modules are data: addresses too
  // (src/site-content.js inlinePageAssets), loaded under connect-src and
  // style-src; a data: address holds only text already in the file.
  // The page itself has no script element; each frame is sandboxed without
  // allow-same-origin.
  const REPLAY_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https: data:; style-src 'unsafe-inline' https: data:; " +
    "font-src data: https:; img-src https: http: data: blob:; connect-src https: data:; media-src https: data: blob:; " +
    "frame-src blob:; worker-src blob:; base-uri 'none'; form-action 'none'";
  // Never allow-same-origin: a srcdoc frame with it would share the page's
  // origin. Forms (a calculator's submit handler), alerts, links in a new tab
  // and downloads work as on the site.
  const REPLAY_SANDBOX = "allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads";
  // A replay frame's height: the visual's height on the page, within reason;
  // the reader can drag the box taller.
  const REPLAY_HEIGHT = { min: 200, max: 1000, fallback: 480 };
  const MAX_POSTER_CHARS = 24 * 1024 * 1024;
  // Token keys after the prefix (see exporter-core's createHtmlTokens): an item
  // index, "b" (table-cell line break), "h" (Thinking label), or an inline
  // element's opening/closing pair ("so"/"sc" strong, "eo"/"ec" em, "do"/"dc"
  // del, "po"/"pc" sup, "qo"/"qc" sub).
  const TOKEN_KEY = "\\d+|b|h|[sedpq][oc]";
  const TAG_TOKENS = { s: "strong", e: "em", d: "del", p: "sup", q: "sub" };
  // Links may lead to the web, mail or a place in the page; images may also be
  // inline pictures. Anything else (another app's protocol, chrome:, file:)
  // stays text.
  const SAFE_LINK = /^(?:https?:|mailto:|#)/i;
  const SAFE_IMAGE = /^(?:https?:|data:image\/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml)[;,])/i;

  function serializeHtml(conversation, options = {}) {
    const markdownit = options.markdownit || (root && root.markdownit);
    const temml = options.temml || (root && root.temml);
    const assets = options.temmlAssets || (root && root.ChatMarkdownExporterTemmlAssets) || { css: "" };
    if (typeof markdownit !== "function" || !temml || typeof temml.renderToString !== "function") {
      throw new Error("The HTML export libraries were not loaded.");
    }
    if (!conversation || conversation.target !== "html" || !conversation.htmlTokens) {
      throw new Error("The conversation was not extracted for the HTML export.");
    }

    const tokens = conversation.htmlTokens;
    // Pictures the export took of the page's visuals, by visual key:
    // { dataUrl, width, height } (CSS pixels), from src/content-script.js.
    const pictures = options.visualImages && typeof options.visualImages === "object" ? options.visualImages : {};
    // Interactive versions, by visual key: { poster, height, hosts, embedded,
    // note }, from src/content-script.js (poster: src/visual-replay.js).
    const replays = options.visualReplays && typeof options.visualReplays === "object" ? options.visualReplays : {};
    // Left out to keep the export within Chrome's size limit, when the content
    // script asks (src/content-script.js): the download copies of the cards'
    // content, then the content itself.
    const contentOptions = { omitDownloads: options.omitContentDownloads === true, omitText: options.omitContentText === true };
    const resolver = createTokenResolver(tokens, temml, pictures, replays, storedImages(options.images), markdownit, contentOptions);
    const md = createMarkdownRenderer(markdownit, tokens, resolver);
    const exportedAt = normalizeExportedAt(options.exportedAt);
    const title = String(conversation.title || "Conversation");
    const siteLabel = conversation.site ? conversation.site.label : "Unknown";
    const rounds = groupMessagesByRound(conversation.messages || []);

    const roundSections = rounds.map((round, index) => {
      const number = index + 1;
      const messages = round.map((message) => renderMessage(message, md, resolver)).join("\n");
      return `<section class="round" id="round-${number}" aria-labelledby="round-${number}-label">\n` +
        `<h2 class="round-label" id="round-${number}-label"><a href="#round-${number}">Round ${number}</a></h2>\n${messages}\n</section>`;
    });

    const warnings = [...(conversation.warnings || [])];
    const visuals = tokens.items.filter((item) => item && item.type === "visual");
    const unpictured = visuals.filter((item) => !pictureFor(pictures, item)).length;
    if (unpictured > 0) {
      const one = unpictured === 1;
      warnings.push(one
        ? "1 inline visual (a chart, diagram or small app) is shown as a labelled box without a picture: it was not drawn on the page (an app that did not open), not on screen long enough to be captured, or the tab was not in view."
        : `${unpictured} inline visuals (charts, diagrams or small apps) are shown as labelled boxes without a picture: they were not drawn on the page (an app that did not open), not on screen long enough to be captured, or the tab was not in view.`);
    }
    if (resolver.stats.mathErrors > 0) {
      const one = resolver.stats.mathErrors === 1;
      warnings.push(one
        ? "1 formula could not be converted to MathML and is shown as its TeX source."
        : `${resolver.stats.mathErrors} formulas could not be converted to MathML and are shown as their TeX source.`);
    }

    const toc = rounds.length > 1 ? renderContents(rounds, tokens) : "";
    const warningNotice = warnings.length > 0
      ? `<p class="notice"><a href="#export-warnings">${warnings.length === 1 ? "1 export warning" : `${warnings.length} export warnings`}</a> at the end of this page.</p>\n`
      : "";
    const warningSection = warnings.length > 0
      ? `<section class="warnings" id="export-warnings" aria-labelledby="export-warnings-label">\n<h2 id="export-warnings-label">Export warnings</h2>\n<ul>\n${warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("\n")}\n</ul>\n</section>\n`
      : "";
    const generator = options.generator ? String(options.generator) : "Chat Markdown Exporter";
    const sourceLink = /^https?:\/\//i.test(String(conversation.url || ""))
      ? `<a href="${escapeAttribute(conversation.url)}" rel="noopener noreferrer">${escapeHtml(conversation.url)}</a>`
      : escapeHtml(conversation.url || "");

    const html = [
      "<!doctype html>",
      "<html>",
      "<head>",
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<meta http-equiv="Content-Security-Policy" content="${resolver.stats.replays > 0 ? REPLAY_CSP : STRICT_CSP}">`,
      '<meta name="referrer" content="no-referrer">',
      '<meta name="color-scheme" content="light dark">',
      `<meta name="generator" content="${escapeAttribute(generator)}">`,
      `<title>${escapeHtml(title)}</title>`,
      `<style>\n${PAGE_CSS}\n${assets.css || ""}\n</style>`,
      "</head>",
      "<body>",
      '<header class="page-header">',
      `<h1>${escapeHtml(title)}</h1>`,
      '<dl class="meta">',
      `<div><dt>Source</dt><dd>${sourceLink}</dd></div>`,
      `<div><dt>Site</dt><dd>${escapeHtml(siteLabel)}</dd></div>`,
      `<div><dt>Exported</dt><dd><time datetime="${escapeAttribute(exportedAt)}">${escapeHtml(exportedAt)}</time></dd></div>`,
      `<div><dt>Messages</dt><dd>${(conversation.messages || []).length} in ${rounds.length} ${rounds.length === 1 ? "round" : "rounds"}</dd></div>`,
      "</dl>",
      `${warningNotice}</header>`,
      toc,
      "<main>",
      roundSections.join("\n") || '<p class="empty">No messages were exported.</p>',
      "</main>",
      warningSection,
      `<footer class="page-footer">Exported by ${escapeHtml(generator)} on ${escapeHtml(exportedAt)}.</footer>`,
      "</body>",
      "</html>",
      "",
    ].filter((part) => part !== "").join("\n");

    // What the content script's size limit can still leave out, and what it did.
    const { contentDownloads, contentTexts, contentDownloadsLeftOut, contentTextsLeftOut } = resolver.stats;
    return { html, warnings, stats: { contentDownloads, contentTexts, contentDownloadsLeftOut, contentTextsLeftOut } };
  }

  function renderMessage(message, md, resolver) {
    const role = String(message.role || "Message");
    const kind = role === "User" ? "user" : role === "Assistant" ? "assistant" : "other";
    let body;
    if (!message.markdown) {
      body = '<p class="empty">(empty message)</p>';
    } else if (kind === "user") {
      body = `<div class="prompt">${renderPromptText(message.markdown, resolver)}</div>`;
    } else {
      body = `<div class="reply">\n${md.render(message.markdown)}</div>`;
    }
    return `<article class="message message-${kind}">\n<h3 class="role">${escapeHtml(role)}</h3>\n${body}\n</article>`;
  }

  // Verbatim prompt text: escaped, web addresses made links, tokens (images,
  // formulas) resolved. Splitting on the tokens first keeps an address from
  // running into a token and keeps the generated markup out of the link scan.
  function renderPromptText(text, resolver) {
    return String(text)
      .split(resolver.splitPattern)
      .map((part, index) => (index % 2 === 1 ? resolver.resolveInline(part) : linkifyText(part)))
      .join("");
  }

  // Raw text in, escaped HTML out, with each web address a link. An address
  // ends at a space, a quote or backtick, a brace or backslash (TeX's
  // \url{...}), typographic punctuation (curly quotes, dashes, ellipses), or
  // CJK text and punctuation, which prompts often run straight into
  // ("见https://example.com，然后").
  function linkifyText(raw) {
    let html = "";
    let last = 0;
    const address = /\bhttps?:\/\/[^\s<>"`{}\\ -⁯　-ヿㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿＀-￯]+/g;
    for (const match of String(raw).matchAll(address)) {
      let url = match[0];
      // Sentence punctuation after an address, and a closing parenthesis the
      // address never opened, are not part of it.
      while (/[.,;:!?'\])]$/.test(url) && !(url.endsWith(")") && countOf(url, "(") >= countOf(url, ")"))) {
        url = url.slice(0, -1);
      }
      if (/^https?:\/\/$/i.test(url)) {
        continue;
      }
      html += escapeHtml(raw.slice(last, match.index));
      html += `<a href="${escapeAttribute(url)}" rel="noopener noreferrer" target="_blank">${escapeHtml(url)}</a>`;
      last = match.index + url.length;
    }
    return html + escapeHtml(raw.slice(last));
  }

  function countOf(text, character) {
    return text.split(character).length - 1;
  }

  function renderContents(rounds, tokens) {
    const items = rounds.map((round, index) => {
      const prompt = round.find((message) => message.role === "User");
      const excerpt = prompt ? promptExcerpt(prompt.markdown, tokens) : "";
      return `<li><a href="#round-${index + 1}">${excerpt ? escapeHtml(excerpt) : `Round ${index + 1}`}</a></li>`;
    });
    return `<nav class="contents" aria-label="Contents">\n<details>\n<summary>Contents (${rounds.length} rounds)</summary>\n<ol>\n${items.join("\n")}\n</ol>\n</details>\n</nav>`;
  }

  // First line of a prompt with its tokens spelled out, shortened.
  function promptExcerpt(text, tokens) {
    const pattern = new RegExp(`${tokens.prefix}(${TOKEN_KEY})x`, "g");
    const plain = String(text || "")
      .replace(pattern, (_match, key) => {
        const item = /^\d+$/.test(key) ? tokens.items[Number(key)] : null;
        if (!item) return key === "b" || key === "h" ? " " : "";
        if (item.type === "math") return item.tex;
        if (item.type === "image") return "[image]";
        if (item.type === "link") return item.text || item.href || "";
        if (item.type === "code" || item.type === "codeblock") return item.text || "";
        return item.title ? `[${item.title}]` : " ";
      })
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) || "";
    const characters = Array.from(plain.replace(/\s+/g, " "));
    return characters.length > PROMPT_EXCERPT_LENGTH
      ? `${characters.slice(0, PROMPT_EXCERPT_LENGTH - 1).join("").trimEnd()}…`
      : characters.join("");
  }

  // Tokens are resolved while markdown-it renders, each by what it stands in:
  // in text they become markup; in code, an image's description or anywhere
  // else that is only text they are spelled out as text; and a token that is a
  // whole paragraph (or tight list item) becomes a block of its own.
  function createMarkdownRenderer(markdownit, tokens, resolver) {
    // No raw HTML, no smart punctuation, no automatic links: the Markdown is the
    // exporter's own, already escaped, and must render exactly as written.
    const md = markdownit({ html: false, linkify: false, typographer: false });
    md.renderer.rules.text = (list, index) => resolver.resolveInline(md.utils.escapeHtml(list[index].content));
    md.renderer.rules.code_inline = (list, index, _options, _env, self) =>
      `<code${self.renderAttrs(list[index])}>${md.utils.escapeHtml(resolver.tokensAsText(list[index].content))}</code>`;
    md.renderer.rules.code_block = (list, index) =>
      `<pre><code>${md.utils.escapeHtml(resolver.tokensAsText(list[index].content))}</code></pre>\n`;
    const renderToken = (list, index, options, _env, self) => self.renderToken(list, index, options);
    // One check for both links and images (markdown-it's own only blocks a few
    // schemes); a rejected destination leaves its Markdown as text.
    md.validateLink = (url) => {
      const value = String(url || "").trim();
      return SAFE_LINK.test(value) || SAFE_IMAGE.test(value);
    };

    const linkOpen = md.renderer.rules.link_open || renderToken;
    md.renderer.rules.link_open = (list, index, options, env, self) => {
      const href = String(list[index].attrGet("href") || "");
      // An inline picture is not a place to go, and a place in the original page
      // (its headings' ids) does not exist in this one: the text stays, unlinked.
      if (/^(?:data:|#)/i.test(href)) {
        list[index].attrs = (list[index].attrs || []).filter(([name]) => name !== "href");
      }
      list[index].attrSet("rel", "noopener noreferrer");
      if (/^(?:https?:|mailto:)/i.test(href)) {
        list[index].attrSet("target", "_blank");
      }
      return linkOpen(list, index, options, env, self);
    };
    md.renderer.rules.image = (list, index, options, env, self) => {
      const token = list[index];
      token.attrSet("alt", resolver.tokensAsText(self.renderInlineAsText(token.children, options, env)));
      // The copy stored in the file, when the export could read the image.
      const stored = resolver.storedImage(token.attrGet("src"), (url) => md.normalizeLink(url));
      if (stored) {
        token.attrSet("src", stored.dataUrl);
        if (Number(stored.width) > 0) token.attrSet("width", String(Math.round(stored.width)));
        if (Number(stored.height) > 0) token.attrSet("height", String(Math.round(stored.height)));
      }
      token.attrSet("loading", "lazy");
      return self.renderToken(list, index, options);
    };
    // Wide tables scroll inside the page instead of widening it.
    md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
    md.renderer.rules.table_close = () => "</table></div>\n";
    md.renderer.rules.fence = (list, index) => {
      const token = list[index];
      const info = token.info ? md.utils.unescapeAll(token.info).trim() : "";
      const language = info.split(/\s+/)[0] || "";
      const label = language ? `<div class="code-language">${md.utils.escapeHtml(language)}</div>` : "";
      const className = language ? ` class="language-${escapeAttribute(language)}"` : "";
      return `<div class="code-block">${label}<pre><code${className}>${md.utils.escapeHtml(resolver.tokensAsText(token.content))}</code></pre></div>\n`;
    };

    // A display formula or a visual standing alone in its paragraph, or in a
    // tight list item (whose paragraph markdown-it hides), is a block.
    md.core.ruler.push("chat_markdown_exporter_blocks", (state) => {
      const list = state.tokens;
      for (let index = 0; index + 2 < list.length; index += 1) {
        if (list[index].type !== "paragraph_open" || list[index + 1].type !== "inline" || list[index + 2].type !== "paragraph_close") {
          continue;
        }
        const block = resolver.standaloneBlock(list[index + 1].content.trim());
        if (block) {
          const replacement = new state.Token("html_block", "", 0);
          replacement.content = `${block}\n`;
          replacement.block = true;
          list.splice(index, 3, replacement);
        }
      }
    });

    // A quote whose first paragraph is only the Thinking token is reasoning:
    // it becomes a collapsible section.
    const thinkingToken = `${tokens.prefix}hx`;
    md.core.ruler.push("chat_markdown_exporter_thinking", (state) => {
      const list = state.tokens;
      for (let index = 0; index < list.length; index += 1) {
        const open = list[index];
        if (
          open.type !== "blockquote_open" ||
          !list[index + 3] ||
          list[index + 1].type !== "paragraph_open" ||
          list[index + 2].type !== "inline" ||
          list[index + 2].content.trim() !== thinkingToken ||
          list[index + 3].type !== "paragraph_close"
        ) {
          continue;
        }
        let depth = 0;
        let close = -1;
        for (let scan = index; scan < list.length; scan += 1) {
          if (list[scan].type === "blockquote_open") depth += 1;
          if (list[scan].type === "blockquote_close") {
            depth -= 1;
            if (depth === 0) {
              close = scan;
              break;
            }
          }
        }
        if (close < 0) {
          continue;
        }
        open.type = "html_block";
        open.content = '<details class="thinking">\n<summary>Thinking</summary>\n<div class="thinking-body">\n';
        list[close].type = "html_block";
        list[close].content = "</div>\n</details>\n";
        list.splice(index + 1, 3);
      }
    });
    return md;
  }

  // The picture taken of a visual item, if it is a well-formed image of this
  // visual: a picture that names a different title or kind (the collector
  // records them) belongs to another box. A box whose title is only the
  // generic fallback (its label was outside the snapshot) cannot tell.
  const GENERIC_VISUAL_TITLES = new Set(["untitled", "drawing", "canvas drawing", "embedded content"]);
  function pictureFor(pictures, entry) {
    const picture = entry && entry.key && Object.prototype.hasOwnProperty.call(pictures, entry.key) ? pictures[entry.key] : null;
    if (!picture || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(String(picture.dataUrl || ""))) {
      return null;
    }
    const comparable = picture.title != null && !GENERIC_VISUAL_TITLES.has(entry.title);
    if (comparable && (picture.title !== entry.title || String(picture.kind || "") !== String(entry.kind || ""))) {
      return null;
    }
    return picture;
  }

  // An interactive version for this visual, or null. The content script keys
  // it by the visual it matched (by title, or by the key on the page).
  function replayFor(replays, entry) {
    const replay = entry && entry.key && Object.prototype.hasOwnProperty.call(replays, entry.key) ? replays[entry.key] : null;
    if (!replay || typeof replay.poster !== "string" || replay.poster.length === 0 || replay.poster.length > MAX_POSTER_CHARS) {
      return null;
    }
    return replay;
  }

  function createTokenResolver(tokens, temml, pictures = {}, replays = {}, images = new Map(), markdownit = null, contentOptions = {}) {
    const prefix = tokens.prefix;
    // contentDownloads / contentTexts: the cards' download links and their
    // content as written (or left out by contentOptions), for the content
    // script's size limit and its warnings.
    const stats = { mathErrors: 0, replays: 0, contentDownloads: 0, contentTexts: 0, contentDownloadsLeftOut: 0, contentTextsLeftOut: 0 };
    const mathCache = new Map();
    const tokenPattern = new RegExp(`${prefix}(${TOKEN_KEY})x`, "g");
    const wholeToken = new RegExp(`^${prefix}(\\d+)x$`);
    const tags = equationTags(tokens.items);

    function item(key) {
      return /^\d+$/.test(key) ? tokens.items[Number(key)] || null : null;
    }

    function mathml(entry) {
      const key = `${entry.display ? "D" : "I"}${entry.tex}`;
      let cached = mathCache.get(key);
      if (!cached) {
        try {
          cached = {
            html: withReferenceText(entry.tex, temml.renderToString(entry.tex, {
              displayMode: entry.display,
              annotate: true,
              throwOnError: true,
              trust: false,
              strict: false,
            })),
            failed: false,
          };
        } catch (error) {
          const source = entry.display ? `$$${entry.tex}$$` : `$${entry.tex}$`;
          cached = {
            html: `<code class="tex-source" title="${escapeAttribute(String((error && error.message) || error))}">${escapeHtml(source)}</code>`,
            failed: true,
          };
        }
        mathCache.set(key, cached);
      }
      // Every occurrence counts, not every distinct formula.
      if (cached.failed) {
        stats.mathErrors += 1;
      }
      return cached.html;
    }

    // Temml leaves \ref and \eqref as empty links that a script of its own would
    // fill; this page runs none, so each shows the tag of the equation that
    // carries that \label anywhere in the conversation, else the label itself.
    function withReferenceText(tex, html) {
      if (!html.includes("tml-ref")) {
        return html;
      }
      // Temml may reorder a formula's parts (a subscript before its superscript),
      // so each empty link is matched by its target, Temml's id for the label.
      const labels = [...String(tex).matchAll(/\\(?:eq)?ref\s*\{([^{}]*)\}/g)].map((found) => found[1].trim());
      const byId = new Map(labels.map((label) => [labelId(label), label]));
      let index = 0;
      const filled = html.replace(/<a href='#([^']*)' class="tml-ref( tml-eqref)?[^"]*"><\/a>/g, (_match, id, eqref) => {
        const label = byId.get(labelId(id)) || labels[index] || id || "?";
        index += 1;
        const shown = tags.get(label) || label;
        return `<mtext>${escapeHtml(eqref ? `(${shown})` : shown)}</mtext>`;
      });
      return /^<math[\s>]/.test(filled) ? filled : `<math>${filled}</math>`;
    }

    // An inline formula too wide for a phone scrolls inside its own box instead
    // of widening the page; short ones keep their place on the text baseline.
    function inlineMath(entry) {
      const html = mathml(entry);
      return entry.tex.length > 40 && /^<math/.test(html) ? `<span class="math-inline">${html}</span>` : html;
    }

    // A visual is one element that is valid wherever its token stands (in a
    // paragraph, a list item, a table cell or a link). A site's visual block, or
    // any visual standing alone, is styled as a box of its own; a drawing inside
    // a sentence is a small label.
    function visual(entry, standalone = false) {
      const title = escapeHtml(entry.title || "untitled");
      const kind = entry.kind ? `<span class="visual-kind">${escapeHtml(entry.kind)}</span>` : "";
      const picture = pictureFor(pictures, entry);
      const pictureHtml = () => {
        const width = Number(picture.width) > 0 ? ` width="${Math.round(picture.width)}"` : "";
        const height = Number(picture.height) > 0 ? ` height="${Math.round(picture.height)}"` : "";
        return `<img class="visual-picture" src="${picture.dataUrl}" alt="${escapeAttribute(entry.title || "visual")}"${width}${height} loading="lazy">`;
      };
      // The interactive version is a block of its own, so only a visual that
      // stands alone (as a site's visual block does) carries one.
      const replay = standalone ? replayFor(replays, entry) : null;
      if (replay) {
        stats.replays += 1;
        return `<div class="visual${picture ? " visual-pictured" : ""} visual-replayable" role="figure" aria-label="${escapeAttribute(entry.title || "untitled")}">` +
          (picture ? pictureHtml() : "") +
          `<span class="visual-label"><span class="visual-title">${title}</span>${kind}</span>` +
          `<span class="visual-note">${picture ? "A picture of the visual as the conversation showed it." : "Not captured: this visual was not pictured."}</span>` +
          `${replayBlock(entry, replay)}</div>`;
      }
      if (picture) {
        return `<span class="visual visual-pictured" role="figure" aria-label="${escapeAttribute(entry.title || "untitled")}">` +
          pictureHtml() +
          `<span class="visual-label"><span class="visual-title">${title}</span>${kind}</span>` +
          `<span class="visual-note">A picture of the visual as the conversation showed it.</span></span>`;
      }
      const note = "Not captured: this visual was not pictured.";
      if (entry.block || standalone) {
        return `<span class="visual" role="figure" aria-label="${escapeAttribute(entry.title || "untitled")}"><span class="visual-label"><span class="visual-title">${title}</span>${kind}</span><span class="visual-note">${note}</span></span>`;
      }
      return `<span class="visual-inline" title="${note}"><span class="visual-title">${title}</span>${kind}</span>`;
    }

    // The copy of an image the export stored in the file, by the address the
    // conversation showed it at (as written, or as markdown-it normalized it).
    let normalizedImages = null;
    function storedImage(src, normalize) {
      const address = String(src || "");
      if (images.has(address)) return images.get(address);
      if (typeof normalize !== "function" || images.size === 0) return null;
      if (!normalizedImages) {
        normalizedImages = new Map();
        for (const [key, value] of images) {
          try {
            normalizedImages.set(normalize(key), value);
          } catch (_error) {
            // an address markdown-it cannot normalize is only matched as written
          }
        }
      }
      return normalizedImages.get(address) || null;
    }

    function image(entry) {
      const alt = escapeAttribute(entry.alt || "image");
      const title = entry.title ? ` title="${escapeAttribute(entry.title)}"` : "";
      const stored = storedImage(entry.src);
      if (stored) {
        return `<img src="${stored.dataUrl}" alt="${alt}"${title}${imageSize(stored)} loading="lazy">`;
      }
      if (!/^(?:https?:|data:image\/)/i.test(String(entry.src || ""))) {
        return escapeHtml(entry.placeholder || `[image: ${entry.alt || "image"}]`);
      }
      return `<img src="${escapeAttribute(entry.src)}" alt="${alt}"${title} loading="lazy">`;
    }

    // An artifact, a generated file or a document from the conversation (the
    // core's "content" item): its card, with its content behind a toggle, as
    // the site shows it in a panel beside the chat.
    function contentBox(entry, standalone = false) {
      const label = String(entry.label || "Content");
      const title = String(entry.title || entry.name || "untitled");
      const href = String(entry.url || "");
      const linked = /^https?:/i.test(href);
      const titleHtml = linked
        ? `<a href="${escapeAttribute(href)}" rel="noopener noreferrer" target="_blank">${escapeHtml(title)}</a>`
        : escapeHtml(title);
      const kind = entry.kind ? `<span class="visual-kind">${escapeHtml(entry.kind)}</span>` : "";
      if (!standalone) {
        return `<span class="visual-inline attachment-inline"><span class="visual-title">${escapeHtml(label)}: ${titleHtml}</span>${kind}</span>`;
      }
      const head = `<span class="visual-label"><span class="attachment-label">${escapeHtml(label)}</span><span class="visual-title">${titleHtml}</span>${kind}</span>`;
      const leftOut = contentOptions.omitText === true && typeof entry.text === "string";
      const text = typeof entry.text === "string" && !leftOut ? entry.text : null;
      const parts = [];
      if (leftOut) stats.contentTextsLeftOut += 1;
      if (text !== null) {
        stats.contentTexts += 1;
        const size = formatSize(text.length);
        const runnable = entry.runnable ? replayFor(replays, entry) : null;
        if (runnable) {
          stats.replays += 1;
          parts.push(replayBlock(entry, runnable, "Open the page", "page"));
        }
        if (entry.kind === "document" || /^(?:markdown|md)$/i.test(String(entry.language || ""))) {
          parts.push(`<details class="attachment-body"><summary>Show the document (${size})</summary>` +
            `<div class="attachment-document">\n${documentRenderer().render(text)}</div></details>`);
        } else {
          const language = String(entry.language || "");
          const className = language ? ` class="language-${escapeAttribute(language)}"` : "";
          const languageLabel = language ? `<div class="code-language">${escapeHtml(language)}</div>` : "";
          parts.push(`<details class="attachment-body"><summary>${entry.runnable ? "Show the page's source" : "Show the file"} (${size})</summary>` +
            `<div class="code-block">${languageLabel}<pre><code${className}>${escapeHtml(text)}</code></pre></div></details>`);
        }
      }
      // Encoded once, and not at all once downloads are left out: the size
      // retries render a large export again.
      const download = contentOptions.omitDownloads === true ? "" : downloadAddress(entry, text);
      if (!download && downloadable(entry, typeof entry.text === "string" ? entry.text : null)) stats.contentDownloadsLeftOut += 1;
      if (download) {
        stats.contentDownloads += 1;
        const name = String(entry.name || title);
        parts.push(`<a class="attachment-download" href="${escapeAttribute(download)}" download="${escapeAttribute(name)}">Download ${escapeHtml(name)}</a>`);
      }
      if (text === null) {
        const stored = STORED_FILE.test(String(entry.dataUrl || ""));
        const note = leftOut
          ? "Content left out to keep the export within Chrome's size limit."
          : entry.omitted
            ? "Content not included: the export's limit for the content of artifacts and files was reached."
            : entry.tooLarge > 0
              ? `Content not included: ${formatSize(entry.tooLarge)} of text.`
              : entry.tooLargeBytes > 0
                ? `Not included: the file is ${entry.tooLargeAtLeast ? "more than " : ""}${formatBytes(entry.tooLargeBytes)}, larger than the export reads.`
                : entry.failed
                  ? "Not captured: the file could not be downloaded from the site."
                  : entry.binary
                    ? (download ? ""
                      : stored ? "Not stored: left out to keep the export within Chrome's size limit."
                        : "Not stored: this file is not text and was too large to keep in this page.")
                    : "Not captured: the export could not read its content.";
        if (note) parts.push(`<span class="visual-note">${escapeHtml(note)}</span>`);
      }
      return `<div class="visual attachment" role="group" aria-label="${escapeAttribute(`${label}: ${title}`)}">${head}${parts.join("")}</div>`;
    }

    // A file with a name can be saved from the page: the stored copy of a file
    // that is not text, or the text itself when it is not too large.
    function downloadable(entry, text) {
      return Boolean(entry.name) &&
        (STORED_FILE.test(String(entry.dataUrl || "")) || (text !== null && text.length <= MAX_DOWNLOAD_CHARS));
    }

    function downloadAddress(entry, text) {
      if (!downloadable(entry, text)) return "";
      if (STORED_FILE.test(String(entry.dataUrl || ""))) return entry.dataUrl;
      // An image that only lived in the page (blob:, a Canvas document's) is
      // its description in the saved file: its address would lead nowhere.
      const saved = text.replace(/!\[([^\]\n]*)\]\(\s*<?blob:[^)\s>]*>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/gi,
        (_match, alt) => (alt.trim() ? `[image: ${alt.trim()}]` : "[image]"));
      const encoded = base64Utf8(saved);
      return encoded ? `data:application/octet-stream;base64,${encoded}` : "";
    }

    // A site's own Markdown (a document, a .md file), rendered on its own:
    // no raw HTML, links checked as in replies, its headings a level below the
    // conversation's.
    let documentMd = null;
    function documentRenderer() {
      if (!documentMd) {
        documentMd = markdownit({ html: false, linkify: false, typographer: false });
        // A blob: image of the page (a Canvas document's) is shown from the
        // copy the export stored, else by its description.
        documentMd.validateLink = (url) => {
          const value = String(url || "").trim();
          return SAFE_LINK.test(value) || SAFE_IMAGE.test(value) || /^blob:/i.test(value);
        };
        const renderToken = (list, index, options, _env, self) => self.renderToken(list, index, options);
        const linkOpen = documentMd.renderer.rules.link_open || renderToken;
        documentMd.renderer.rules.link_open = (list, index, options, env, self) => {
          const href = String(list[index].attrGet("href") || "");
          if (/^(?:data:|#|blob:)/i.test(href)) {
            list[index].attrs = (list[index].attrs || []).filter(([name]) => name !== "href");
          }
          list[index].attrSet("rel", "noopener noreferrer");
          if (/^(?:https?:|mailto:)/i.test(href)) {
            list[index].attrSet("target", "_blank");
          }
          return linkOpen(list, index, options, env, self);
        };
        documentMd.renderer.rules.image = (list, index, options, env, self) => {
          const token = list[index];
          const alt = self.renderInlineAsText(token.children, options, env);
          const stored = storedImage(token.attrGet("src"), (url) => documentMd.normalizeLink(url));
          if (stored) {
            token.attrSet("src", stored.dataUrl);
            if (Number(stored.width) > 0) token.attrSet("width", String(Math.round(stored.width)));
            if (Number(stored.height) > 0) token.attrSet("height", String(Math.round(stored.height)));
          } else if (!SAFE_IMAGE.test(String(token.attrGet("src") || ""))) {
            return escapeHtml(alt ? `[image: ${alt}]` : "[image]");
          }
          token.attrSet("alt", alt);
          token.attrSet("loading", "lazy");
          return self.renderToken(list, index, options);
        };
        const heading = (list, index, options, _env, self) => {
          const level = Math.min(6, Number(list[index].tag.slice(1)) + 3);
          list[index].tag = `h${level}`;
          return self.renderToken(list, index, options);
        };
        documentMd.renderer.rules.heading_open = heading;
        documentMd.renderer.rules.heading_close = heading;
        documentMd.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
        documentMd.renderer.rules.table_close = () => "</table></div>\n";
        documentMd.renderer.rules.fence = (list, index) => {
          const token = list[index];
          const info = token.info ? documentMd.utils.unescapeAll(token.info).trim() : "";
          const language = info.split(/\s+/)[0] || "";
          const languageLabel = language ? `<div class="code-language">${escapeHtml(language)}</div>` : "";
          const className = language ? ` class="language-${escapeAttribute(language)}"` : "";
          return `<div class="code-block">${languageLabel}<pre><code${className}>${escapeHtml(token.content)}</code></pre></div>\n`;
        };
      }
      return documentMd;
    }

    // A link the site made in a prompt (the core's "link" item).
    function link(entry) {
      const text = escapeHtml(entry.text || entry.href || "");
      const href = String(entry.href || "");
      // A place in the original page does not exist in this one.
      if (!SAFE_LINK.test(href) || href.startsWith("#")) {
        return text;
      }
      const target = /^(?:https?:|mailto:)/i.test(href) ? ' target="_blank"' : "";
      return `<a href="${escapeAttribute(href)}" rel="noopener noreferrer"${target}>${text}</a>`;
    }

    // Escaped HTML in, with each token's markup in its place.
    function resolveInline(html) {
      return String(html).replace(tokenPattern, (match, key) => {
        if (key === "b") return "<br>";
        if (key === "h") return "<strong>Thinking</strong>";
        if (TAG_TOKENS[key[0]] && key.length === 2) {
          return key[1] === "o" ? `<${TAG_TOKENS[key[0]]}>` : `</${TAG_TOKENS[key[0]]}>`;
        }
        const entry = item(key);
        if (!entry) return "";
        if (entry.type === "math") {
          return entry.display ? `<span class="math-display">${mathml(entry)}</span>` : inlineMath(entry);
        }
        if (entry.type === "visual") return visual(entry);
        if (entry.type === "image") return image(entry);
        if (entry.type === "content") return contentBox(entry);
        if (entry.type === "link") return link(entry);
        // Code keeps its exact text (runs of spaces included).
        if (entry.type === "code") return `<code>${escapeHtml(entry.text || "")}</code>`;
        if (entry.type === "codeblock") {
          const language = entry.language ? ` class="language-${escapeAttribute(entry.language)}"` : "";
          return `<pre class="prompt-code"><code${language}>${escapeHtml(entry.text || "")}</code></pre>`;
        }
        return "";
      });
    }

    // Plain text in and out, for places that hold only text (code, an image's
    // description): each token spelled out.
    function tokensAsText(text) {
      return String(text).replace(tokenPattern, (match, key) => {
        if (key === "b") return " ";
        if (key === "h") return "Thinking";
        const entry = item(key);
        if (!entry) return "";
        if (entry.type === "math") return entry.display ? `$$${entry.tex}$$` : `$${entry.tex}$`;
        if (entry.type === "visual") return `[${entry.title || "visual"}]`;
        if (entry.type === "image") return entry.alt || "image";
        if (entry.type === "content") return `[${entry.label || "Content"}: ${entry.title || entry.name || "untitled"}]`;
        if (entry.type === "link") return entry.text || entry.href || "";
        if (entry.type === "code" || entry.type === "codeblock") return entry.text || "";
        return "";
      });
    }

    // The block markup for a paragraph that is only this token, or null.
    function standaloneBlock(content) {
      const match = wholeToken.exec(content);
      const entry = match ? item(match[1]) : null;
      if (entry && entry.type === "math" && entry.display) {
        return `<div class="math-display">${mathml(entry)}</div>`;
      }
      if (entry && entry.type === "visual") {
        return visual(entry, true);
      }
      if (entry && entry.type === "content") {
        return contentBox(entry, true);
      }
      return null;
    }

    return {
      stats,
      resolveInline,
      tokensAsText,
      standaloneBlock,
      storedImage,
      // For String.split: captures the whole token, so the odd parts are tokens.
      splitPattern: new RegExp(`(${prefix}(?:${TOKEN_KEY})x)`),
    };
  }

  // Closed at first: the frame's poster writes the visual's document only once
  // the section is open and in view (src/visual-replay.js), so a reader who
  // never opens it runs nothing and loads nothing.
  function replayBlock(entry, replay, summary = "Run the interactive version", subject = "visual") {
    const measured = Number(replay.height);
    const height = Math.round(Math.min(REPLAY_HEIGHT.max, Math.max(REPLAY_HEIGHT.min, measured > 0 ? measured : REPLAY_HEIGHT.fallback)));
    const hosts = Array.isArray(replay.hosts)
      ? replay.hosts.map(String).filter((host) => /^[a-z0-9.-]+(?::\d+)?$/i.test(host))
      : [];
    let sources = "";
    if (replay.embedded) {
      sources = hosts.length > 0
        ? ` Its libraries are saved in this file, except those from ${listText(hosts)}, which load from the web.`
        : " Its libraries are saved in this file.";
    } else if (hosts.length > 0) {
      sources = ` When opened, it loads libraries from ${listText(hosts)}.`;
    }
    const note = typeof replay.note === "string" && replay.note ? ` ${replay.note}` : "";
    const title = `Interactive version: ${entry.title || "visual"}`;
    return `<details class="visual-replay"><summary>${escapeHtml(summary)}</summary>` +
      `<div class="visual-replay-frame" style="height:${height}px">` +
      `<iframe sandbox="${REPLAY_SANDBOX}" title="${escapeAttribute(title)}" referrerpolicy="no-referrer" srcdoc="${escapeAttribute(replay.poster)}"></iframe></div>` +
      `<span class="visual-note">${escapeHtml(`It runs the ${subject}'s own code in a frame kept apart from this page.${note}${sources}`)}</span></details>`;
  }

  // Images the export stored in the file, by the address the conversation
  // showed them at: { dataUrl, width?, height? } (CSS pixels for a picture of
  // the image), from src/content-script.js. Only well-formed image data.
  function storedImages(value) {
    const images = new Map();
    if (!value || typeof value !== "object") return images;
    for (const [address, entry] of Object.entries(value)) {
      if (entry && STORED_IMAGE.test(String(entry.dataUrl || ""))) {
        images.set(address, entry);
      }
    }
    return images;
  }

  function imageSize(entry) {
    const width = Number(entry.width) > 0 ? ` width="${Math.round(entry.width)}"` : "";
    const height = Number(entry.height) > 0 ? ` height="${Math.round(entry.height)}"` : "";
    return width + height;
  }

  function formatSize(characters) {
    if (characters < 1024) return `${characters} characters`;
    if (characters < 1024 * 1024) return `${Math.round(characters / 1024)} KB`;
    return `${(characters / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} bytes`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  // UTF-8 text as base64, in the browser and in Node alike.
  function base64Utf8(text) {
    try {
      const bytes = new TextEncoder().encode(String(text));
      let binary = "";
      for (let start = 0; start < bytes.length; start += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(start, start + 0x8000));
      }
      return typeof btoa === "function" ? btoa(binary) : Buffer.from(binary, "binary").toString("base64");
    } catch (_error) {
      return "";
    }
  }

  function listText(items) {
    return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
  }

  // \label{name} -> the \tag{...} of the same row (a row of an aligned block
  // ends at a top-level "\\"; one inside a matrix does not end it), across the
  // conversation. Rows without an explicit \tag are numbered by the renderer
  // alone, so their references show the label.
  function equationTags(items) {
    const tags = new Map();
    for (const entry of items || []) {
      if (!entry || entry.type !== "math" || !/\\label\s*\{/.test(entry.tex)) continue;
      for (const row of topLevelRows(String(entry.tex))) {
        const label = /\\label\s*\{([^{}]*)\}/.exec(row);
        const tag = /\\tag\*?\s*\{((?:[^{}]|\{[^{}]*\})*)\}/.exec(row);
        if (label && tag && !tags.has(label[1].trim())) {
          tags.set(label[1].trim(), tagText(tag[1]));
        }
      }
    }
    return tags;
  }

  // The formula's rows: "\\" splits only at the depth of its rows, inside the
  // environment that wraps the whole formula (aligned, gather...), or at the
  // top when nothing wraps it. A "\\" inside a nested matrix never splits.
  function topLevelRows(tex) {
    const rows = [];
    const trimmed = tex.trim();
    const wrapped = /^\\begin\s*\{([^}]*)\}[\s\S]*\\end\s*\{\1\}$/.test(trimmed);
    const rowDepth = wrapped ? 1 : 0;
    let depth = 0;
    let start = 0;
    const pattern = /\\begin\s*\{[^}]*\}|\\end\s*\{[^}]*\}|\\\\/g;
    for (const match of tex.matchAll(pattern)) {
      if (match[0].startsWith("\\begin")) {
        depth += 1;
      } else if (match[0].startsWith("\\end")) {
        depth -= 1;
      } else if (depth === rowDepth) {
        rows.push(tex.slice(start, match.index));
        start = match.index + match[0].length;
      }
    }
    rows.push(tex.slice(start));
    return rows;
  }

  // "\text{C}" -> "C": a tag as the reader sees it.
  function tagText(tag) {
    return String(tag).replace(/\\[a-zA-Z]+\s*/g, "").replace(/[{}]/g, "").trim();
  }

  // Temml's id for a label keeps only letters, digits, "-" and "_".
  function labelId(label) {
    return String(label || "").replace(/[^A-Za-z0-9_-]/g, "");
  }

  // Same grouping as the Markdown export: a new round when a User message
  // follows an Assistant one; other roles stay in the current round.
  function groupMessagesByRound(messages) {
    const rounds = [];
    let current = null;
    let lastConversational = null;
    for (const message of messages) {
      const conversational = message.role === "User" || message.role === "Assistant";
      if (!current || (message.role === "User" && lastConversational !== null && lastConversational !== "User")) {
        current = [];
        rounds.push(current);
      }
      current.push(message);
      if (conversational) {
        lastConversational = message.role;
      }
    }
    return rounds;
  }

  function normalizeExportedAt(value) {
    if (!value) {
      return new Date().toISOString();
    }
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function escapeAttribute(value) {
    return escapeHtml(value).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  const PAGE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #1f2328;
  --muted: #59636e;
  --border: #d1d9e0;
  --surface: #f6f8fa;
  --prompt-bg: #eef3fb;
  --prompt-border: #c9d7ee;
  --link: #0969da;
  --accent: #8250df;
  --code-bg: #f6f8fa;
  --warn-bg: #fff8e5;
  --warn-border: #e9c46a;
  --error: #cf222e;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --fg: #e6edf3;
    --muted: #9198a1;
    --border: #3d444d;
    --surface: #151b23;
    --prompt-bg: #142238;
    --prompt-border: #26446e;
    --link: #4493f8;
    --accent: #ab7df8;
    --code-bg: #151b23;
    --warn-bg: #2a2111;
    --warn-border: #7a5c16;
    --error: #ff7b72;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0 auto;
  max-width: 52rem;
  padding: 24px 16px 48px;
  background: var(--bg);
  color: var(--fg);
  font: 16px/1.65 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", "PingFang SC", "Hiragino Sans", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
  overflow-wrap: break-word;
}
a { color: var(--link); }
a:not([href]) { color: inherit; text-decoration: none; }
.page-header h1 { font-size: 1.75rem; line-height: 1.25; margin: 0 0 12px; }
.meta { display: grid; gap: 2px; margin: 0 0 12px; font-size: 0.875rem; color: var(--muted); }
.meta div { display: flex; gap: 8px; min-width: 0; }
.meta dt { flex: 0 0 5.5rem; font-weight: 600; }
.meta dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.notice { margin: 8px 0 0; padding: 8px 12px; border: 1px solid var(--warn-border); border-radius: 8px; background: var(--warn-bg); font-size: 0.875rem; }
.contents { margin: 16px 0 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); }
.contents summary { cursor: pointer; padding: 8px 12px; font-weight: 600; }
.contents ol { margin: 0; padding: 0 16px 12px 44px; font-size: 0.9375rem; }
.contents li { margin: 2px 0; }
.round { border-top: 1px solid var(--border); margin-top: 28px; padding-top: 8px; }
.round-label { font-size: 0.8125rem; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); margin: 8px 0; }
.round-label a { color: inherit; text-decoration: none; }
.message { margin: 12px 0 20px; }
.role { font-size: 0.75rem; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); margin: 0 0 6px; }
.message-assistant .role { color: var(--accent); }
.prompt { white-space: pre-wrap; padding: 12px 16px; border: 1px solid var(--prompt-border); border-radius: 12px; background: var(--prompt-bg); }
.prompt img { display: block; max-width: min(100%, 28rem); height: auto; margin: 6px 0; border-radius: 6px; }
.prompt-code { margin: 6px 0; padding: 10px 12px; border: 1px solid var(--prompt-border); border-radius: 8px; background: var(--bg); overflow-x: auto; white-space: pre; }
.reply > :first-child { margin-top: 0; }
.reply > :last-child { margin-bottom: 0; }
.reply h4, .reply h5, .reply h6 { line-height: 1.3; margin: 1.4em 0 0.5em; }
.reply h4 { font-size: 1.3rem; }
.reply h5 { font-size: 1.12rem; }
.reply h6 { font-size: 1rem; }
.reply p, .reply ul, .reply ol, .reply blockquote, .reply .code-block, .reply .table-wrap, .reply .math-display, .reply figure { margin: 0 0 1em; }
.reply ul, .reply ol { padding-left: 1.6em; }
.reply li > p { margin: 0.4em 0; }
.reply blockquote { margin-left: 0; padding: 0 0 0 1em; border-left: 3px solid var(--border); color: var(--muted); }
.reply hr { border: 0; border-top: 1px solid var(--border); margin: 1.5em 0; }
.reply img { max-width: 100%; height: auto; }
code { font-family: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace; font-size: 0.875em; }
:not(pre) > code { padding: 0.15em 0.35em; border-radius: 5px; background: var(--code-bg); white-space: break-spaces; }
.code-block { border: 1px solid var(--border); border-radius: 8px; background: var(--code-bg); overflow: hidden; }
.code-language { padding: 4px 12px; border-bottom: 1px solid var(--border); font-size: 0.75rem; color: var(--muted); font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
.code-block pre { margin: 0; padding: 12px; overflow-x: auto; line-height: 1.5; }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; font-size: 0.9375rem; }
th, td { border: 1px solid var(--border); padding: 6px 10px; text-align: left; vertical-align: top; }
th { background: var(--surface); }
.math-display { display: block; overflow-x: auto; overflow-y: hidden; padding: 2px 0; }
.math-inline { display: inline-block; max-width: 100%; overflow-x: auto; overflow-y: hidden; vertical-align: middle; }
.math-display math { margin: 0.25em 0; }
.tex-source { white-space: pre-wrap; color: var(--error); }
.thinking { margin: 0 0 1em; border: 1px solid var(--border); border-left: 3px solid var(--accent); border-radius: 8px; background: var(--surface); }
.thinking > summary { cursor: pointer; padding: 6px 12px; font-weight: 600; color: var(--muted); }
.thinking-body { padding: 0 14px 4px; }
.thinking-body > :first-child { margin-top: 4px; }
.visual { display: block; margin: 0.5em 0 1em; padding: 12px 14px; border: 1px dashed var(--border); border-radius: 8px; background: var(--surface); }
.visual-label { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; }
.visual-title { font-weight: 600; }
.visual-kind { font-size: 0.8125rem; color: var(--muted); }
.visual-note { display: block; margin-top: 4px; font-size: 0.8125rem; color: var(--muted); }
.visual-pictured { border-style: solid; }
.visual-picture { display: block; max-width: 100%; height: auto; margin: 0 0 8px; border-radius: 6px; border: 1px solid var(--border); }
.visual-inline { display: inline-flex; gap: 6px; align-items: baseline; padding: 0 6px; border: 1px dashed var(--border); border-radius: 6px; background: var(--surface); }
.visual-replay { margin-top: 10px; }
.visual-replay > summary { cursor: pointer; font-size: 0.875rem; font-weight: 600; color: var(--link); }
.visual-replay-frame { margin-top: 8px; min-height: 160px; resize: vertical; overflow: hidden; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); }
.visual-replay-frame iframe { display: block; width: 100%; height: 100%; border: 0; }
.attachment { border-style: solid; }
.attachment-label { font-size: 0.75rem; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); }
.attachment-body { margin-top: 8px; }
.attachment-body > summary { cursor: pointer; font-size: 0.875rem; font-weight: 600; color: var(--link); }
.attachment-body > .code-block { margin-top: 8px; }
.attachment-body .code-block pre { max-height: 40rem; overflow: auto; }
.attachment-document { margin-top: 8px; padding: 12px 16px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); }
.attachment-document > :first-child { margin-top: 0; }
.attachment-document > :last-child { margin-bottom: 0; }
.attachment-document p, .attachment-document ul, .attachment-document ol, .attachment-document blockquote, .attachment-document .code-block, .attachment-document .table-wrap { margin: 0 0 1em; }
.attachment-document img { max-width: 100%; height: auto; }
.attachment-download { display: inline-block; margin-top: 8px; font-size: 0.875rem; }
.visual-replay + .attachment-body { margin-top: 10px; }
.empty { color: var(--muted); font-style: italic; }
.warnings { margin-top: 32px; padding: 12px 16px; border: 1px solid var(--warn-border); border-radius: 8px; background: var(--warn-bg); }
.warnings h2 { font-size: 1rem; margin: 0 0 6px; }
.warnings ul { margin: 0; padding-left: 1.2em; }
.page-footer { margin-top: 32px; font-size: 0.8125rem; color: var(--muted); }
@media print {
  body { max-width: none; padding: 0; }
  .contents, .visual-replay, .attachment-download { display: none; }
  .code-block, .math-display, .prompt, .visual, tr { break-inside: avoid; }
  a { color: inherit; }
}`;

  return {
    __version: HTML_EXPORT_VERSION,
    serializeHtml,
  };
});
