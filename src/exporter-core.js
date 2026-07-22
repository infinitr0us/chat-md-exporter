(function attachExporter(root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ChatMarkdownExporter = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function createExporter() {
  const ELEMENT_NODE = 1;
  const TEXT_NODE = 3;
  const ROLE_LABELS = {
    assistant: "Assistant",
    ai: "Assistant",
    claude: "Assistant",
    gpt: "Assistant",
    model: "Assistant",
    system: "System",
    tool: "Tool",
    user: "User",
    human: "User",
  };

  const CONTENT_SELECTORS = [
    "[data-message-content]",
    "[data-testid='message-content']",
    "[data-testid='markdown']",
    ".standard-markdown",
    ".font-claude-response",
    ".markdown",
    ".prose",
    ".font-claude-message",
  ];

  // Always stripped — content-typed UI artifacts we never want in markdown.
  const ALWAYS_REMOVABLE_SELECTORS = [
    "[data-testid*='copy']",
    "[data-testid*='share']",
    "[data-testid*='regenerate']",
    "[data-testid*='message-actions']",
    // Kimi sticky headers inside code/table blocks (language label + copy button)
    // and its hidden markmap preview SVGs.
    ".segment-code .sticky-release",
    ".markdown-table .sticky-release",
    ".markdown-preview-content",
    // Gemini screen-reader-only labels ("You said" / "Gemini said").
    ".cdk-visually-hidden",
  ];

  // Thinking/tool-call/reasoning blocks. Stripped by default; preserved when the
  // `includeThinking` option is set so users can audit chain-of-thought output.
  // The Kimi/DeepSeek/Gemini containers must be listed here (not just skipped by
  // the per-site segment pickers) so reasoning-only/streaming fallback paths —
  // which render a whole turn node — don't leak chain-of-thought when the option
  // is off.
  const THINKING_REMOVABLE_SELECTORS = [
    "[data-testid='tool-call']",
    "[data-testid='thinking']",
    "[data-testid='reasoning']",
    "[data-testid*='cot-']",
    ".cot-message",
    "[data-thinking]",
    ".thinking-container",
    ".ds-think-content",
    "thinking-overlay",
  ];

  // Generic interactive elements are only stripped when they sit inside a known UI
  // affordance container. This keeps assistant-authored buttons/forms in normal content.
  const UI_AFFORDANCE_CONTAINER_SELECTORS = [
    "[class*='message-action']",
    "[class*='message-toolbar']",
    "[class*='message-controls']",
    "[class*='message-footer']",
    "[class*='copy-button']",
    "[class*='share-button']",
    "[class*='regenerate']",
    "[data-testid*='message-actions']",
    "[data-testid*='message-toolbar']",
  ];

  const UI_AFFORDANCE_ELEMENT_TAGS = new Set([
    "button",
    "form",
    "input",
    "textarea",
    "select",
    "nav",
    "menu",
  ]);

  const VISUAL_WRAP_CHAR_LIMIT = 4000;
  const MARKDOWN_MAX_HEADING_LEVEL = 6;
  const ROUND_HEADING_LEVEL = 2;
  const CORE_VERSION = 3;
  // Prefix of the per-equation warning emitted by readMath; extractConversation
  // aggregates consecutive duplicates into a single counted notice.
  const SOURCE_LESS_MATH_WARNING = "Math was rendered without an embedded TeX source";

  function detectSite(inputUrl) {
    let url;
    try {
      url = new URL(inputUrl);
    } catch (_error) {
      return null;
    }

    const host = url.hostname.toLowerCase();
    if (host === "chat.openai.com" || host === "chatgpt.com" || host.endsWith(".chatgpt.com")) {
      return { id: "chatgpt", label: "ChatGPT" };
    }
    if (host === "claude.ai" || host.endsWith(".claude.ai")) {
      return { id: "claude", label: "Claude" };
    }
    if (host === "kimi.com" || host.endsWith(".kimi.com")) {
      return { id: "kimi", label: "Kimi" };
    }
    if (host === "deepseek.com" || host.endsWith(".deepseek.com")) {
      return { id: "deepseek", label: "DeepSeek" };
    }
    if (host === "gemini.google.com") {
      return { id: "gemini", label: "Gemini" };
    }
    return null;
  }

  function extractConversation(doc, options = {}) {
    const url = options.url || (doc.location && doc.location.href) || "";
    const site = detectSite(url);
    if (!site) {
      throw new Error("Unsupported page. Open a ChatGPT, Claude, Kimi, DeepSeek, or Gemini conversation first.");
    }

    const warnings = [];
    const includeThinking = !!options.includeThinking;
    const renderOptions = { includeThinking };
    const extractor = SITE_EXTRACTORS[site.id] || extractChatGptMessages;
    const rawMessages = options.snapshots && options.snapshots.length > 0
      ? messagesFromSnapshots(options.snapshots, site, renderOptions)
      : extractor(doc, renderOptions);

    const filledMessages = fillUnknownRoles(rawMessages, warnings);
    const messages = filledMessages
      .map((message) => ({
        role: normalizeRole(message.role),
        markdown: renderMessageMarkdown(message, warnings, { includeThinking }),
      }))
      .filter((message) => message.markdown.length > 0);

    if (messages.length === 0) {
      warnings.push("No chat messages were found on the page. The site layout may have changed.");
    }

    if (options.captureStats && options.captureStats.passes != null) {
      const stats = options.captureStats;
      if (stats.truncated) {
        warnings.push("The scroll pass limit was reached before the end of the conversation — the export may be incomplete. Try exporting again.");
      }
      if (stats.snapshotCount > 0 && stats.snapshotCount > messages.length * 2) {
        warnings.push(`Captured ${stats.snapshotCount} message snapshots but only ${messages.length} were rendered to Markdown — some may have been filtered as empty.`);
      }
    }

    return {
      site,
      url,
      title: cleanTitle(options.title || doc.title || "Conversation"),
      messages,
      warnings: uniqueStrings(aggregateSourceLessMathWarnings(warnings)),
    };
  }

  // Kimi math carries no TeX source, so a single conversation can emit dozens of
  // identical-shape notices (32 in the reference capture). Collapse them into one
  // counted warning with a small sample so the popup stays readable.
  function aggregateSourceLessMathWarnings(warnings) {
    const samples = [];
    const rest = [];
    for (const warning of warnings) {
      if (warning.startsWith(SOURCE_LESS_MATH_WARNING)) {
        const match = /:\s*"([\s\S]*)"$/.exec(warning);
        samples.push(match ? match[1] : "");
      } else {
        rest.push(warning);
      }
    }
    if (samples.length === 0) {
      return warnings;
    }
    const shown = samples
      .filter(Boolean)
      .slice(0, 3)
      .map((sample) => `"${sample}"`)
      .join(", ");
    const detail = shown ? ` (e.g. ${shown}${samples.length > 3 ? ", ..." : ""})` : "";
    rest.push(
      `${samples.length} math ${samples.length === 1 ? "expression was" : "expressions were"} rendered without an embedded TeX source${detail}; flattened visual text was exported instead.`,
    );
    return rest;
  }

  function fillUnknownRoles(messages, warnings) {
    const result = [];
    let lastRole = null;
    let warned = false;
    for (const message of messages) {
      let role = message.role;
      if (!role) {
        if (!warned) {
          warnings.push("One or more messages had no detectable role; falling back to user/assistant alternation. Site DOM may have changed.");
          warned = true;
        }
        role = lastRole === "user" ? "assistant" : "user";
      }
      result.push({ ...message, role });
      lastRole = role;
    }
    return result;
  }

  function messagesFromSnapshots(snapshots, site, renderOptions = {}) {
    const out = [];
    for (const snap of snapshots) {
      if (!snap || !snap.clone) continue;
      if (snap.role === "turn-pair") {
        out.push(...splitTurnPairSnapshot(site.id, snap.clone, renderOptions));
        continue;
      }
      out.push(...refineSnapshotMessage(site.id, snap.clone, snap.role, renderOptions));
    }
    return out;
  }

  function splitTurnPairSnapshot(siteId, clone, renderOptions) {
    if (siteId === "gemini") {
      return splitGeminiTurnPair(clone, renderOptions);
    }
    const messages = [];
    const userNode = queryOne(clone, "[data-testid='user-message'], .font-user-message");
    const assistantNodes = findClaudeAssistantContentNodes(clone, renderOptions);
    if (userNode) {
      messages.push({ node: userNode, role: "user" });
    }
    if (assistantNodes.length > 0) {
      messages.push({ nodes: assistantNodes, role: "assistant" });
    }
    return messages;
  }

  // Snapshot clones hold the same turn nodes the live extractors refine, so route
  // them through the same per-site logic to keep both paths consistent.
  function refineSnapshotMessage(siteId, node, role, renderOptions) {
    if (siteId === "kimi") {
      return refineKimiMessage(node, role, renderOptions);
    }
    if (siteId === "deepseek") {
      return refineDeepseekMessage(node, role, renderOptions);
    }
    return [{ node, role: role || null }];
  }

  function extractChatGptMessages(doc) {
    const roleNodes = queryAll(doc, "[data-message-author-role]");
    if (roleNodes.length > 0) {
      return dedupeContained(roleNodes).map((node) => ({
        node,
        role: node.getAttribute("data-message-author-role"),
      }));
    }

    return queryAll(doc, "article, [data-testid^='conversation-turn-']")
      .map((node) => ({ node, role: inferRole(node) }))
      .filter((message) => message.node);
  }

  function extractClaudeMessages(doc, renderOptions = {}) {
    const pairMessages = extractClaudeTurnPairs(doc, renderOptions);
    if (pairMessages.length > 0) {
      return pairMessages;
    }

    const candidates = [];
    addCandidates(candidates, queryAll(doc, "[data-testid='user-message']"), "user");
    addCandidates(candidates, queryAll(doc, "[data-testid='assistant-message']"), "assistant");
    addCandidates(candidates, queryAll(doc, ".font-claude-response"), "assistant");
    addCandidates(candidates, queryAll(doc, "[data-is-streaming]"), "assistant");
    addCandidates(candidates, queryAll(doc, ".font-claude-message"), "assistant");
    addCandidates(
      candidates,
      queryAll(doc, "[data-testid*='message']"),
      null,
      (node) => inferRole(node),
    );

    return sortByDocumentOrder(dedupeCandidates(candidates)).map((candidate) => ({
      node: candidate.node,
      role: candidate.role,
    }));
  }

  const CLAUDE_TURN_PAIR_SELECTORS = [
    "[data-test-render-count]",
    "[data-testid='conversation-turn']",
    "[data-testid^='conversation-turn-']",
    "[data-testid='turn']",
  ].join(", ");

  function extractClaudeTurnPairs(doc, renderOptions = {}) {
    const containers = uniqueNodes(queryAll(doc, CLAUDE_TURN_PAIR_SELECTORS));
    const messages = [];
    for (const container of containers) {
      const userNode = queryOne(container, "[data-testid='user-message'], .font-user-message");
      const assistantNodes = findClaudeAssistantContentNodes(container, renderOptions);

      if (userNode) {
        messages.push({ node: userNode, role: "user" });
      }
      if (assistantNodes.length > 0) {
        messages.push({ nodes: assistantNodes, role: "assistant" });
      }
    }
    return messages;
  }

  function findClaudeAssistantContentNodes(container, renderOptions = {}) {
    const markdownSegments = uniqueNodes(
      queryAll(
        container,
        ".font-claude-response .standard-markdown, [data-is-streaming] .standard-markdown",
      ),
    ).filter(hasSubstantiveContent);

    if (renderOptions.includeThinking) {
      const responseNode = queryOne(container, ".font-claude-response, [data-is-streaming]");
      if (markdownSegments.length === 0 && responseNode) {
        return [responseNode];
      }
      const thinkingRoot = responseNode || container;
      const thinkingSegments = queryAll(thinkingRoot, THINKING_REMOVABLE_SELECTORS.join(", "));
      const allSegments = dedupeContained(
        uniqueNodes([...markdownSegments, ...thinkingSegments]).filter(hasSubstantiveContent),
      );
      if (allSegments.length > 0) {
        return allSegments.slice().sort(compareNodePosition);
      }
    }

    if (markdownSegments.length > 0) {
      return markdownSegments;
    }

    const responseNode = queryOne(container, ".font-claude-response, [data-is-streaming]");
    return responseNode ? [responseNode] : [];
  }

  // Kimi (kimi.com): flat list of .chat-content-item-{user,assistant} items keyed by
  // data-archer-id. Class names are the stable surface; data-v-* attributes are Vue
  // scoped-style hashes that change per build and must not be selected on.
  function extractKimiMessages(doc, renderOptions = {}) {
    return listKimiTurns(doc).flatMap((turn) => refineKimiMessage(turn.node, turn.role, renderOptions));
  }

  function listKimiTurns(doc) {
    return queryAll(doc, ".chat-content-item-user, .chat-content-item-assistant")
      .map((node) => {
        const archerId = attr(node, "data-archer-id").trim();
        return {
          node,
          role: matchesSelector(node, ".chat-content-item-user") ? "user" : "assistant",
          signature: archerId ? `kimi:id:${archerId}` : textSignature(node, "kimi"),
        };
      })
      .filter((turn) => turn.signature);
  }

  function refineKimiMessage(node, role, renderOptions = {}) {
    if (role === "user") {
      return [{ node: queryOne(node, ".user-content") || node, role: "user" }];
    }
    const segments = [];
    if (renderOptions.includeThinking) {
      segments.push(...queryAll(node, ".thinking-container .toolcall-content .markdown"));
    }
    // The direct-child combinator keeps the thinking block's own .markdown-container
    // (nested deeper under .container-block) out of the answer segments.
    segments.push(...queryAll(node, ".segment-content-box > .markdown-container > .markdown"));
    const substantive = uniqueNodes(segments).filter(hasSubstantiveContent);
    if (substantive.length === 0) {
      return [{ node: queryOne(node, ".segment-content-box") || node, role: "assistant" }];
    }
    return [{ nodes: substantive, role: "assistant" }];
  }

  // DeepSeek (chat.deepseek.com): virtualized list where each .ds-message holds one
  // message. Assistant messages carry .ds-assistant-message-main-content; user
  // messages are unmarked plain text. No stable message ids — only the positional
  // data-virtual-list-item-key on the wrapper.
  function extractDeepseekMessages(doc, renderOptions = {}) {
    return listDeepseekTurns(doc).flatMap((turn) => refineDeepseekMessage(turn.node, turn.role, renderOptions));
  }

  function listDeepseekTurns(doc) {
    return queryAll(doc, ".ds-message")
      .map((node) => {
        const holder = typeof node.closest === "function" ? node.closest("[data-virtual-list-item-key]") : null;
        const key = holder ? attr(holder, "data-virtual-list-item-key").trim() : "";
        // Assistant while reasoning-only too: during streaming the answer marker
        // .ds-assistant-message-main-content doesn't exist yet, but .ds-think-content
        // only ever appears on assistant turns. Without this, a reasoning-only
        // node is misclassified as user and its thinking is exported by the user path.
        const isAssistant = queryOne(node, ".ds-assistant-message-main-content") || queryOne(node, ".ds-think-content");
        return {
          node,
          role: isAssistant ? "assistant" : "user",
          signature: key ? `deepseek:key:${key}` : textSignature(node, "deepseek"),
        };
      })
      .filter((turn) => turn.signature);
  }

  function refineDeepseekMessage(node, role, renderOptions = {}) {
    if (role === "user") {
      return [{ node, role: "user" }];
    }
    const segments = [];
    if (renderOptions.includeThinking) {
      segments.push(...queryAll(node, ".ds-think-content .ds-markdown"));
    }
    const answer = queryOne(node, ".ds-assistant-message-main-content");
    if (answer) {
      segments.push(answer);
    }
    if (segments.length === 0) {
      return [{ node, role: "assistant" }];
    }
    return [{ nodes: uniqueNodes(segments), role: "assistant" }];
  }

  // Gemini (gemini.google.com): each .conversation-container pairs one <user-query>
  // with one <model-response>, like Claude's turn pairs. The container id is the
  // stable turn id (also embedded in response ids as r_<id>). data-test-id (with a
  // dash) is the stable hook; Angular _ngcontent-*/ng-star-inserted attributes are
  // build-specific and must not be selected on.
  function extractGeminiMessages(doc, renderOptions = {}) {
    return listGeminiTurnPairs(doc).flatMap((turn) => splitGeminiTurnPair(turn.node, renderOptions));
  }

  function listGeminiTurnPairs(doc) {
    return uniqueNodes(queryAll(doc, ".conversation-container"))
      .filter((node) => queryOne(node, "user-query") || queryOne(node, "model-response"))
      .map((node) => ({
        node,
        role: "turn-pair",
        signature: stableSignature(node, "pair") || textSignature(node, "pair"),
      }))
      .filter((turn) => turn.signature);
  }

  function splitGeminiTurnPair(container, renderOptions = {}) {
    const messages = [];
    const userContent = queryOne(container, "user-query .query-text") || queryOne(container, "user-query");
    if (userContent) {
      messages.push({ node: userContent, role: "user" });
    }
    const segments = [];
    if (renderOptions.includeThinking) {
      segments.push(...queryAll(container, "model-response thinking-overlay").filter(hasSubstantiveContent));
    }
    const answer =
      queryOne(container, "model-response message-content .markdown") ||
      queryOne(container, "model-response .markdown");
    if (answer) {
      segments.push(answer);
    }
    if (segments.length > 0) {
      messages.push({ nodes: uniqueNodes(segments), role: "assistant" });
    }
    return messages;
  }

  const SITE_EXTRACTORS = {
    chatgpt: extractChatGptMessages,
    claude: extractClaudeMessages,
    kimi: extractKimiMessages,
    deepseek: extractDeepseekMessages,
    gemini: extractGeminiMessages,
  };

  function addCandidates(target, nodes, role, roleFactory) {
    for (const node of nodes) {
      target.push({
        node,
        role: role || (roleFactory ? roleFactory(node) : null),
      });
    }
  }

  function inferRole(node) {
    // Check each attribute in isolation so a Tailwind class fragment containing the literal
    // word "user" doesn't override a role-bearing data-* attribute.
    const explicitRole = firstNonEmpty(
      attr(node, "data-message-author-role"),
      attr(node, "data-author"),
      attr(node, "data-role"),
    ).toLowerCase();
    if (/\b(user|human)\b/.test(explicitRole)) return "user";
    if (/\b(assistant|claude|gpt|model|ai)\b/.test(explicitRole)) return "assistant";

    const testId = attr(node, "data-testid").toLowerCase();
    if (/(^|-)user(-message)?\b/.test(testId)) return "user";
    if (/(^|-)(assistant|claude|gpt|model)(-message)?\b/.test(testId)) return "assistant";

    const ariaLabel = attr(node, "aria-label").toLowerCase();
    if (/\b(user|human)\b/.test(ariaLabel)) return "user";
    if (/\b(assistant|claude|gpt|model|ai)\b/.test(ariaLabel)) return "assistant";

    return null;
  }

  function normalizeRole(role) {
    const key = String(role || "").trim().toLowerCase();
    return ROLE_LABELS[key] || titleCase(key || "message");
  }

  function findContentNode(node) {
    for (const selector of CONTENT_SELECTORS) {
      const match = queryOne(node, selector);
      if (match) {
        return match;
      }
    }
    return node;
  }

  function renderMessageMarkdown(message, warnings, renderOptions = {}) {
    const state = { warnings, includeThinking: !!renderOptions.includeThinking };
    const nodes = message.nodes && message.nodes.length > 0 ? message.nodes : [message.node];
    return nodes
      .map((node) => {
        if (!node) {
          return "";
        }
        const contentNode = findContentNode(node);
        // findContentNode can select a descendant of a stripped container (e.g. a
        // .markdown nested inside a thinking block), bypassing the per-node removal
        // check in nodeToMarkdown. Honor removability along the whole ancestor
        // chain so stripped reasoning cannot leak back in through this shortcut.
        if (isRemovableWithin(contentNode, node, state)) {
          return "";
        }
        return cleanMessageMarkdown(nodeToMarkdown(contentNode, state));
      })
      .filter(Boolean)
      .join("\n\n");
  }

  function isRemovableWithin(contentNode, boundaryNode, state) {
    let current = contentNode;
    while (current && current.nodeType === ELEMENT_NODE) {
      if (isRemovableNode(current, state)) {
        return true;
      }
      if (current === boundaryNode) {
        break;
      }
      current = current.parentElement;
    }
    return false;
  }

  function nodeToMarkdown(node, state) {
    if (!node) {
      return "";
    }
    if (node.nodeType === TEXT_NODE) {
      return normalizeText(node.nodeValue);
    }
    if (node.nodeType !== ELEMENT_NODE) {
      return renderChildren(node, state);
    }
    if (isRemovableNode(node, state)) {
      return "";
    }
    if (isCodeLanguageLabel(node)) {
      return "";
    }

    const math = readMath(node, state);
    if (math) {
      return math.tex ? formatMath(math.tex, math.display) : normalizeText(math.fallbackText || "");
    }

    const tag = node.localName || node.tagName.toLowerCase();
    // Kimi renders prose paragraphs as <div class="paragraph"> instead of <p>;
    // treat them as blocks so consecutive paragraphs don't merge into one line.
    if (tag === "div" && /(^|\s)paragraph(\s|$)/.test(String(node.className || ""))) {
      return block(renderChildren(node, state));
    }
    switch (tag) {
      case "br":
        return "\n";
      case "p":
        return block(cleanInline(renderChildren(node, state)));
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        return renderHeading(node, state, Number(tag.slice(1)));
      case "pre":
        return renderCodeBlock(node);
      case "code-block":
        // Gemini wraps fenced code in a custom <code-block> element holding a
        // .code-block-decoration header (language label + copy/download buttons)
        // and a plain <code> body — render it as a fenced block, not inline code.
        return renderCodeBlock(node);
      case "generated-file":
        // Gemini attachment card for a file it generated. Not interactive chrome:
        // the filename is substantive, so keep a stable placeholder and drop only
        // the Open/Download button inside.
        return renderGeneratedFile(node);
      case "code":
        return renderInlineCode(node.textContent);
      case "ul":
        return renderList(node, state, false);
      case "ol":
        return renderList(node, state, true);
      case "li":
        return cleanListItem(renderChildren(node, state));
      case "blockquote":
        return renderBlockquote(node, state);
      case "a":
        return renderLink(node, state);
      case "img":
        return renderImage(node);
      case "figure":
        return renderFigure(node, state);
      case "table":
        return renderTable(node, state);
      case "thead":
      case "tbody":
      case "tfoot":
      case "tr":
      case "th":
      case "td":
        return renderChildren(node, state);
      case "strong":
      case "b":
        return wrapInline("**", renderChildren(node, state));
      case "em":
      case "i":
        return wrapInline("*", renderChildren(node, state));
      default:
        return renderChildren(node, state);
    }
  }

  function renderChildren(node, state) {
    return Array.from(node.childNodes || [])
      .map((child) => nodeToMarkdown(child, state))
      .join("");
  }

  function readMath(node, state) {
    if (!isMathCandidate(node)) {
      return null;
    }

    const directSource = firstNonEmpty(
      attr(node, "data-latex"),
      attr(node, "data-tex"),
      attr(node, "data-math"),
      attr(node, "data-math-source"),
    );
    const scriptSource = readScriptMath(node);
    const annotation = queryOne(node, "annotation[encoding*='tex'], annotation[encoding*='TeX']");
    const annotationSource = annotation ? annotation.textContent : "";
    const tex = normalizeTex(firstNonEmpty(directSource, scriptSource, annotationSource));
    const display = isDisplayMath(node);

    if (tex) {
      return { tex, display };
    }

    const fallbackText = cleanInline(node.textContent || "");
    if (fallbackText) {
      state.warnings.push(`${SOURCE_LESS_MATH_WARNING}: "${truncate(fallbackText, 80)}"`);
    }
    return { fallbackText, display };
  }

  function isMathCandidate(node) {
    const tag = node.localName || "";
    const type = attr(node, "type").toLowerCase();
    const className = String(node.className || "").toLowerCase();
    if (
      attr(node, "data-latex") ||
      attr(node, "data-tex") ||
      attr(node, "data-math") ||
      attr(node, "data-math-source")
    ) {
      return true;
    }
    if (tag === "math" || tag === "mjx-container" || (tag === "script" && type.includes("math/tex"))) {
      return true;
    }
    return /\b(katex|katex-display|mathjax|math-inline|math-display|tex2jax)\b/.test(className);
  }

  function readScriptMath(node) {
    const tag = node.localName || "";
    const type = attr(node, "type").toLowerCase();
    if (tag === "script" && type.includes("math/tex")) {
      return node.textContent;
    }
    const script = queryOne(node, "script[type*='math/tex']");
    return script ? script.textContent : "";
  }

  function isDisplayMath(node) {
    const type = attr(node, "type").toLowerCase();
    const displayAttr = attr(node, "data-display").toLowerCase();
    const className = String(node.className || "").toLowerCase();
    if (displayAttr === "true" || type.includes("mode=display")) {
      return true;
    }
    if (/\b(katex-display|math-display|display-math)\b/.test(className)) {
      return true;
    }
    const closest = typeof node.closest === "function" ? node.closest(".katex-display, .math-display, .display-math") : null;
    return Boolean(closest);
  }

  function formatMath(tex, display) {
    if (display) {
      return `\n$$\n${tex}\n$$\n\n`;
    }
    return `$${tex}$`;
  }

  function renderHeading(node, state, level) {
    return `${"#".repeat(level)} ${cleanInline(renderChildren(node, state))}\n\n`;
  }

  function renderCodeBlock(node) {
    const code = queryOne(node, "code") || node;
    let language = detectCodeLanguage(code, node);
    let source = extractCodeText(code);
    // Gemini code-execution output starts its code text with an internal channel
    // marker line (e.g. ```text?code_stdout&code_event_index=1). Drop the marker
    // and keep only its safe language prefix rather than leaking the metadata
    // into the export as a bogus fence info string.
    const execMarker = /^\s*```([A-Za-z0-9_+#.-]*)\?code_[^\n]*(?:\n|$)/.exec(source);
    if (execMarker) {
      source = source.slice(execMarker[0].length).replace(/\n*$/, "");
      if (!language) {
        language = normalizeLanguageLabel(execMarker[1]) || "text";
      }
    }
    const fence = createBacktickFence(source, 3);
    return `\n${fence}${language}\n${source}\n${fence}\n\n`;
  }

  function detectCodeLanguage(code, blockNode) {
    return firstNonEmpty(
      normalizeLanguageLabel(attr(code, "data-language")),
      normalizeLanguageLabel(attr(code, "data-lang")),
      normalizeLanguageLabel(attr(blockNode, "data-language")),
      normalizeLanguageLabel(attr(blockNode, "data-lang")),
      languageFromClass(code),
      languageFromClass(blockNode),
      findNearbyCodeLanguageLabel(blockNode),
    );
  }

  function extractCodeText(code) {
    const literal = String(code.textContent || "");
    if (literal.includes("\n")) {
      return literal.replace(/\n*$/, "");
    }

    const brSeparated = extractBrSeparatedCodeText(code);
    if (brSeparated !== null) {
      return brSeparated;
    }

    const lineNodes = findCodeLineNodes(code);
    if (lineNodes.length > 1) {
      return lineNodes.map((line) => String(line.textContent || "")).join("\n").replace(/\n*$/, "");
    }

    const visualText = extractVisualWrappedCodeText(code);
    if (visualText) {
      return visualText;
    }

    return literal.replace(/\n*$/, "");
  }

  function extractBrSeparatedCodeText(code) {
    if (!queryOne(code, "br")) {
      return null;
    }
    const parts = [];
    (function walk(node) {
      for (const child of node.childNodes || []) {
        if (child.nodeType === TEXT_NODE) {
          parts.push(String(child.nodeValue || ""));
        } else if (child.nodeType === ELEMENT_NODE) {
          if ((child.localName || "").toLowerCase() === "br") {
            parts.push("\n");
          } else {
            walk(child);
          }
        }
      }
    })(code);
    return parts.join("").replace(/\n*$/, "");
  }

  function extractVisualWrappedCodeText(code) {
    const ownerDocument = code && code.ownerDocument;
    if (!ownerDocument || typeof ownerDocument.createRange !== "function") {
      return "";
    }

    const literalLength = String(code.textContent || "").length;
    if (literalLength === 0 || literalLength > VISUAL_WRAP_CHAR_LIMIT) {
      return "";
    }

    const textNodes = collectTextNodes(code).filter((node) => String(node.nodeValue || "").length > 0);
    if (textNodes.length === 0) {
      return "";
    }

    const rows = [];
    const range = ownerDocument.createRange();
    let seenAnyRect = false;
    let distinctRows = 0;
    try {
      for (const textNode of textNodes) {
        const value = String(textNode.nodeValue || "");
        if (value.length === 0) continue;
        const breaks = findLineBreakOffsets(range, textNode, value);
        if (breaks.length > 0) {
          seenAnyRect = true;
        }
        let cursor = 0;
        for (const offset of breaks) {
          appendCharsToCurrentRow(rows, value.slice(cursor, offset));
          startNewRow(rows);
          distinctRows += 1;
          cursor = offset;
        }
        appendCharsToCurrentRow(rows, value.slice(cursor));
      }
    } finally {
      if (typeof range.detach === "function") {
        range.detach();
      }
    }

    if (!seenAnyRect || distinctRows < 1) {
      return "";
    }
    return rows.map((row) => row.text.replace(/[ \t]+$/g, "")).join("\n").replace(/\n*$/, "");
  }

  // Find offsets at which the visual top-coordinate changes (i.e. soft-wrap points)
  // without measuring every character. Probes at coarse intervals (and at word
  // boundaries when present), then binary-searches the precise boundary between
  // probes whose top coordinates differ.
  function findLineBreakOffsets(range, textNode, value) {
    const breaks = [];
    const probes = buildProbePositions(value);
    let lastTop = null;
    let lastOffset = 0;
    for (const offset of probes) {
      const rect = measureCharacterRect(range, textNode, offset);
      if (!rect) {
        lastOffset = offset;
        continue;
      }
      if (lastTop != null && Math.abs(rect.top - lastTop) > 2) {
        const breakAt = locateLineBreak(range, textNode, lastOffset, offset, lastTop);
        if (breakAt > 0 && breakAt > (breaks[breaks.length - 1] || -1)) {
          breaks.push(breakAt);
        }
      }
      lastTop = rect.top;
      lastOffset = offset;
    }
    return breaks;
  }

  function buildProbePositions(value) {
    const probes = new Set();
    const step = 8;
    for (let i = 0; i < value.length; i += step) {
      probes.add(i);
    }
    // Also probe just before word boundaries — visual wraps almost always land there.
    for (let i = 0; i < value.length; i += 1) {
      if (/[\s,;:.()[\]{}]/.test(value[i])) {
        probes.add(i);
      }
    }
    probes.add(value.length - 1);
    return Array.from(probes).sort((a, b) => a - b);
  }

  function locateLineBreak(range, textNode, low, high, previousTop) {
    let lo = low;
    let hi = high;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const rect = measureCharacterRect(range, textNode, mid);
      if (rect && Math.abs(rect.top - previousTop) <= 2) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  function appendCharsToCurrentRow(rows, chars) {
    if (chars.length === 0) return;
    if (rows.length === 0) {
      rows.push({ text: chars });
      return;
    }
    rows[rows.length - 1].text += chars;
  }

  function startNewRow(rows) {
    rows.push({ text: "" });
  }

  function collectTextNodes(node) {
    if (!node) {
      return [];
    }
    if (node.nodeType === TEXT_NODE) {
      return [node];
    }
    return Array.from(node.childNodes || []).flatMap((child) => collectTextNodes(child));
  }

  function measureCharacterRect(range, textNode, offset) {
    try {
      range.setStart(textNode, offset);
      range.setEnd(textNode, offset + 1);
      const rects = Array.from(range.getClientRects ? range.getClientRects() : []);
      return rects.find((rect) => rect && Number.isFinite(rect.top)) || null;
    } catch (_error) {
      return null;
    }
  }

  function findCodeLineNodes(code) {
    const explicitLines = uniqueNodes(queryAll(code, "[data-line], .line, .cm-line, .view-line, [role='row']"));
    if (explicitLines.length > 1) {
      return explicitLines;
    }

    const blockChildren = directChildren(code).filter(isBlockCodeLine);
    return blockChildren.length > 1 ? blockChildren : [];
  }

  function isBlockCodeLine(node) {
    const tag = node.localName || "";
    const className = String(node.className || "").toLowerCase();
    return (
      tag === "div" ||
      tag === "p" ||
      attr(node, "data-line") ||
      attr(node, "role") === "row" ||
      /\b(line|cm-line|view-line)\b/.test(className)
    );
  }

  function languageFromClass(node) {
    const className = String((node && node.className) || "");
    const match = className.match(/(?:^|\s)(?:language|lang)-([A-Za-z0-9_+#.-]+)/);
    return match ? normalizeLanguageLabel(match[1]) : "";
  }

  function findNearbyCodeLanguageLabel(blockNode) {
    const headerLabel = findHeaderCodeLanguageLabel(blockNode);
    if (headerLabel) {
      return headerLabel;
    }
    let node = blockNode;
    let depth = 0;
    while (node && node.parentElement && depth < 3) {
      const label = findSiblingCodeLanguageLabel(node) || findDescendantCodeLanguageLabel(node.parentElement, node);
      if (label) {
        return label;
      }
      node = node.parentElement;
      depth += 1;
    }
    return "";
  }

  function findHeaderCodeLanguageLabel(blockNode) {
    // Prefer an explicit code-block parent's sticky header; fall back to any sticky
    // descendant only when its text is short enough to plausibly be a language label.
    // Gemini instead labels blocks via a .code-block-decoration header that also
    // contains "Copy code"/"Download code" button text — strip that before judging.
    const containers = collectCodeBlockAncestors(blockNode);
    for (const container of containers) {
      const header = queryOne(container, "[class*='sticky'], [class*='code-block-decoration']");
      if (!header) continue;
      const raw = String(header.textContent || "")
        .replace(/\s*(?:copy|download)\s+code\s*/gi, " ")
        .trim();
      if (raw.length === 0 || raw.length > 24) continue;
      const normalized = normalizeLanguageLabel(raw);
      if (normalized) return normalized;
    }
    return "";
  }

  function collectCodeBlockAncestors(blockNode) {
    const containers = [blockNode];
    let cursor = blockNode && blockNode.parentElement;
    let depth = 0;
    while (cursor && depth < 3) {
      if (
        matchesSelector(cursor, "[class*='code-block']") ||
        matchesSelector(cursor, "[data-testid*='code-block']")
      ) {
        containers.push(cursor);
      }
      cursor = cursor.parentElement;
      depth += 1;
    }
    return containers;
  }

  function findSiblingCodeLanguageLabel(node) {
    const parent = node && node.parentElement;
    const siblings = parent ? Array.from(parent.children || []) : [];
    const index = siblings.indexOf(node);
    for (let offset = index - 1; offset >= 0; offset -= 1) {
      if (isCodeLanguageLabel(siblings[offset])) {
        return readCodeLanguageLabel(siblings[offset]);
      }
    }
    return "";
  }

  function findDescendantCodeLanguageLabel(root, excludedNode) {
    const label = queryOne(root, "[data-testid*='code-language'], .code-language, [data-code-language]");
    if (!label || label === excludedNode || contains(excludedNode, label)) {
      return "";
    }
    return readCodeLanguageLabel(label);
  }

  function isCodeLanguageLabel(node) {
    const testId = attr(node, "data-testid").toLowerCase();
    const className = String((node && node.className) || "").toLowerCase();
    return (
      testId.includes("code-language") ||
      attr(node, "data-code-language") ||
      /\bcode-language\b/.test(className)
    );
  }

  function readCodeLanguageLabel(node) {
    return normalizeLanguageLabel(firstNonEmpty(attr(node, "data-code-language"), node.textContent));
  }

  function normalizeLanguageLabel(value) {
    const label = cleanInline(value)
      .replace(/copy\s+code/gi, "")
      .replace(/^language\s*[:\-]\s*/i, "")
      .trim();
    if (!label) {
      return "";
    }
    return label.split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9_+#.-]/g, "");
  }

  function renderInlineCode(source) {
    const value = String(source || "");
    const fence = createBacktickFence(value, 1);
    const needsPadding =
      value.startsWith("`") ||
      value.endsWith("`") ||
      (value.startsWith(" ") && value.endsWith(" ") && value.trim().length > 0);
    const padding = needsPadding ? " " : "";
    return `${fence}${padding}${value}${padding}${fence}`;
  }

  function createBacktickFence(value, minimumLength) {
    const runs = String(value || "").match(/`+/g) || [];
    const longestRun = runs.reduce((longest, run) => Math.max(longest, run.length), 0);
    return "`".repeat(Math.max(minimumLength, longestRun + 1));
  }

  function renderList(node, state, ordered) {
    const items = directChildren(node).filter((child) => child.localName === "li");
    const lines = items.map((item, index) => {
      const marker = ordered ? `${index + 1}.` : "-";
      return `${marker} ${cleanListItem(renderChildren(item, state))}`;
    });
    return `${lines.join("\n")}\n\n`;
  }

  function cleanListItem(markdown) {
    return cleanMessageMarkdown(markdown)
      .replace(/\n/g, "\n  ")
      .trim();
  }

  function renderBlockquote(node, state) {
    const markdown = cleanMessageMarkdown(renderChildren(node, state));
    const quoted = markdown
      .split("\n")
      .map((line) => (line ? `> ${line}` : ">"))
      .join("\n");
    return `${quoted}\n\n`;
  }

  function renderLink(node, state) {
    const label = cleanInline(renderChildren(node, state)) || attr(node, "href");
    const href = attr(node, "href");
    if (!href) {
      return label;
    }
    return `[${escapeLinkLabel(label)}](${href})`;
  }

  function renderImage(node) {
    const src = attr(node, "src") || attr(node, "data-src");
    const alt = cleanInline(attr(node, "alt"));
    const title = cleanInline(attr(node, "title"));
    if (!src) {
      return alt ? `[image: ${escapeLinkLabel(alt)}]` : "";
    }
    const safeAlt = escapeLinkLabel(alt || "image");
    if (title) {
      return `![${safeAlt}](${src} "${title.replace(/"/g, '\\"')}")`;
    }
    return `![${safeAlt}](${src})`;
  }

  function renderFigure(node, state) {
    const inner = renderChildren(node, state).trim();
    return inner ? `${inner}\n\n` : "";
  }

  function renderGeneratedFile(node) {
    // The card's [data-test-id='file-name'] element carries the full filename in
    // its title; its visible text drops the extension, with .file-type-lr holding
    // the bare type ("MD"). No durable download URL exists in the DOM (the img is
    // just a file-type icon), so a plain placeholder is the faithful rendering.
    const nameNode = queryOne(node, "[data-test-id='file-name']") || queryOne(node, "[class*='file-name']");
    let name = nameNode ? firstNonEmpty(attr(nameNode, "title"), cleanInline(nameNode.textContent || "")) : "";
    if (name && !/\.[A-Za-z0-9]{1,8}$/.test(name)) {
      const typeNode = queryOne(node, "[class*='file-type']");
      const type = typeNode ? cleanInline(typeNode.textContent || "").toLowerCase() : "";
      if (type && /^[a-z0-9]{1,8}$/.test(type)) {
        name = `${name}.${type}`;
      }
    }
    return `\n[Generated file: ${name || "attachment"}]\n\n`;
  }

  function renderTable(node, state) {
    const rows = queryAll(node, "tr")
      .map((row) => directChildren(row).filter((cell) => cell.localName === "th" || cell.localName === "td"))
      .filter((cells) => cells.length > 0)
      .map((cells) => cells.map((cell) => escapeTableCell(cleanInline(renderChildren(cell, state)))));

    if (rows.length === 0) {
      return "";
    }

    const width = Math.max(...rows.map((row) => row.length));
    const paddedRows = rows.map((row) => {
      const copy = row.slice();
      while (copy.length < width) {
        copy.push("");
      }
      return copy;
    });
    const header = paddedRows[0];
    const separator = Array.from({ length: width }, () => "---");
    const body = paddedRows.slice(1);
    const lines = [header, separator, ...body].map((row) => `| ${row.join(" | ")} |`);
    return `${lines.join("\n")}\n\n`;
  }

  function serializeMarkdown(conversation, options = {}) {
    const exportedAt = normalizeExportedAt(options.exportedAt);
    const lines = [
      renderAtxHeading(1, conversation.title || "Conversation"),
      "",
      `- Source: ${conversation.url}`,
      `- Exported: ${exportedAt}`,
      `- Site: ${conversation.site ? conversation.site.label : "Unknown"}`,
      "",
    ];

    groupMessagesByRound(conversation.messages || []).forEach((round, index) => {
      const roundHeading = renderAtxHeading(ROUND_HEADING_LEVEL, `Round ${index + 1}`);
      const roundHeadingLevel = readAtxHeadingLevel(roundHeading) || ROUND_HEADING_LEVEL;
      const turnHeadingLevel = Math.min(MARKDOWN_MAX_HEADING_LEVEL, roundHeadingLevel + 1);
      lines.push(roundHeading, "");
      for (const message of round) {
        const turnHeading = renderAtxHeading(turnHeadingLevel, message.role);
        const detectedTurnHeadingLevel = readAtxHeadingLevel(turnHeading) || turnHeadingLevel;
        const content = message.markdown
          ? normalizeMarkdownHeadingLevels(message.markdown, detectedTurnHeadingLevel)
          : "_(empty message)_";
        lines.push(turnHeading, "", content, "");
      }
    });

    if (conversation.warnings && conversation.warnings.length > 0) {
      lines.push(renderAtxHeading(ROUND_HEADING_LEVEL, "Export Warnings"), "");
      for (const warning of conversation.warnings) {
        lines.push(`- ${warning}`);
      }
      lines.push("");
    }

    return `${lines.join("\n").trimEnd()}\n`;
  }

  function renderAtxHeading(level, text) {
    const safeLevel = Math.max(1, Math.min(MARKDOWN_MAX_HEADING_LEVEL, Number(level) || 1));
    return `${"#".repeat(safeLevel)} ${cleanInline(text)}`;
  }

  function readAtxHeadingLevel(markdownHeading) {
    const match = String(markdownHeading || "").match(/^(#{1,6})(?=[ \t]|$)/);
    return match ? match[1].length : 0;
  }

  function normalizeMarkdownHeadingLevels(markdown, parentHeadingLevel) {
    const text = String(markdown || "");
    let shallowestLevel = MARKDOWN_MAX_HEADING_LEVEL + 1;

    mapMarkdownOutsideFences(text, (line) => {
      const heading = findAtxHeadingToken(line);
      if (heading) {
        shallowestLevel = Math.min(shallowestLevel, heading.level);
      }
      return line;
    });

    if (shallowestLevel > MARKDOWN_MAX_HEADING_LEVEL) {
      return text;
    }

    const safeParentLevel = Math.max(
      0,
      Math.min(MARKDOWN_MAX_HEADING_LEVEL - 1, Number(parentHeadingLevel) || 0),
    );
    const offset = Math.max(0, safeParentLevel + 1 - shallowestLevel);
    if (offset === 0) {
      return text;
    }

    return mapMarkdownOutsideFences(text, (line) => {
      const heading = findAtxHeadingToken(line);
      if (!heading) {
        return line;
      }
      const shiftedLevel = Math.min(MARKDOWN_MAX_HEADING_LEVEL, heading.level + offset);
      return `${line.slice(0, heading.index)}${"#".repeat(shiftedLevel)}${line.slice(heading.index + heading.level)}`;
    });
  }

  function findAtxHeadingToken(line) {
    const match = String(line || "").match(
      /^((?: {0,3}>[ \t]?)*(?: {0,3}(?:[-+*]|\d+[.)])[ \t]+)? {0,3})(#{1,6})(?=[ \t]|$)/,
    );
    return match ? { index: match[1].length, level: match[2].length } : null;
  }

  function mapMarkdownOutsideFences(markdown, transformLine) {
    const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
    let fence = null;
    return lines.map((line, index) => {
      if (fence) {
        if (isFenceClosing(line, fence)) {
          fence = null;
        }
        return line;
      }
      const opening = readFenceOpening(line);
      if (opening) {
        fence = opening;
        return line;
      }
      return transformLine(line, index);
    }).join("\n");
  }

  function readFenceOpening(line) {
    const match = String(line || "").match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!match || (match[1][0] === "`" && match[2].includes("`"))) {
      return null;
    }
    return { character: match[1][0], length: match[1].length };
  }

  function isFenceClosing(line, fence) {
    const match = String(line || "").match(/^ {0,3}(`+|~+)[ \t]*$/);
    return Boolean(
      match &&
      match[1][0] === fence.character &&
      match[1].length >= fence.length &&
      Array.from(match[1]).every((character) => character === fence.character)
    );
  }

  function groupMessagesByRound(messages) {
    const rounds = [];
    let currentRound = null;
    let lastConversationalRole = null;
    for (const message of messages) {
      const isConversational = message.role === "User" || message.role === "Assistant";
      const startNewRound =
        !currentRound ||
        (message.role === "User" &&
          lastConversationalRole !== null &&
          lastConversationalRole !== "User");
      if (startNewRound) {
        currentRound = [];
        rounds.push(currentRound);
      }
      currentRound.push(message);
      if (isConversational) {
        lastConversationalRole = message.role;
      }
    }
    return rounds;
  }

  const DEFAULT_FILENAME_TEMPLATE = "{site}-{title}-{timestamp}.md";

  function createFilename(title, siteId, date = new Date(), template) {
    const timestamp = toTimestamp(date instanceof Date ? date : new Date(date));
    const safeTitle = sanitizeFilenameSegment(title || "conversation").slice(0, 80) || "conversation";
    const safeSite = sanitizeFilenameSegment(siteId || "chat") || "chat";
    const tokens = { site: safeSite, title: safeTitle, timestamp };
    const candidate = String(template || DEFAULT_FILENAME_TEMPLATE).replace(
      /\{(site|title|timestamp)\}/g,
      (_, key) => tokens[key],
    );
    const trimmed = sanitizeFilenamePath(candidate);
    if (!trimmed) {
      return `${safeSite}-${safeTitle}-${timestamp}.md`;
    }
    return /\.md$/i.test(trimmed) ? trimmed : `${trimmed}.md`;
  }

  function sanitizeFilenamePath(value) {
    const normalized = String(value || "")
      .replace(NBSP_RE, " ")
      .replace(CTRL_RE, " ")
      .replace(/\\+/g, "/")
      .replace(/\/{2,}/g, "/");
    return normalized
      .split("/")
      .map((segment) => sanitizeFilenameSegment(segment))
      .filter(Boolean)
      .join("/");
  }

  function listConversationTurns(doc) {
    const url = (doc && doc.location && doc.location.href) || "";
    const site = detectSite(url);
    if (!site) {
      return [];
    }
    if (site.id === "chatgpt") {
      return queryAll(doc, "[data-message-author-role]").map((node) => ({
        node,
        role: node.getAttribute("data-message-author-role"),
        signature: stableSignature(node, "msg") || textSignature(node, "msg"),
      })).filter((turn) => turn.signature);
    }
    if (site.id === "kimi") {
      return listKimiTurns(doc);
    }
    if (site.id === "deepseek") {
      return listDeepseekTurns(doc);
    }
    if (site.id === "gemini") {
      return listGeminiTurnPairs(doc);
    }
    const pairs = uniqueNodes(queryAll(doc, CLAUDE_TURN_PAIR_SELECTORS));
    if (pairs.length > 0) {
      return pairs.map((node) => ({
        node,
        role: "turn-pair",
        signature: textSignature(node, "pair"),
      })).filter((turn) => turn.signature);
    }
    const candidates = [];
    addCandidates(candidates, queryAll(doc, "[data-testid='user-message']"), "user");
    addCandidates(candidates, queryAll(doc, "[data-testid='assistant-message']"), "assistant");
    addCandidates(candidates, queryAll(doc, ".font-claude-response"), "assistant");
    addCandidates(candidates, queryAll(doc, ".font-claude-message"), "assistant");
    return sortByDocumentOrder(dedupeCandidates(candidates)).map((candidate) => ({
      node: candidate.node,
      role: candidate.role,
      signature: textSignature(candidate.node, candidate.role || "msg"),
    })).filter((turn) => turn.signature);
  }

  function stableSignature(node, prefix) {
    const id = attr(node, "data-message-id") || attr(node, "data-turn-id") || attr(node, "id");
    if (id && id.trim().length > 0) {
      return `${prefix}:id:${id.trim()}`;
    }
    return "";
  }

  function textSignature(node, prefix) {
    const text = normalizeText(node.textContent || "").trim().slice(0, 240);
    if (text.length === 0) {
      return "";
    }
    return `${prefix}:t:${hashString(text)}:${text.length}`;
  }

  function hashString(value) {
    const text = String(value || "");
    let hash = 5381;
    for (let i = 0; i < text.length; i += 1) {
      hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
    }
    return (hash >>> 0).toString(36);
  }

  function findConversationScroller(doc, win) {
    const fallback = doc && (doc.scrollingElement || doc.documentElement || doc.body);
    if (!doc) {
      return fallback || null;
    }

    const firstTurn = listConversationTurns(doc).find((turn) => turn && turn.node);
    let current = firstTurn ? firstTurn.node.parentElement : null;
    while (current && current !== doc.body && current !== doc.documentElement) {
      if (isConversationScrollContainer(current, win)) {
        return current;
      }
      current = current.parentElement;
    }
    return fallback || null;
  }

  function isConversationScrollContainer(node, win) {
    const className = String((node && node.className) || "");
    const hasScrollClass =
      /(?:^|\s)(?:[^\s:]+:)*overflow-y-(?:auto|scroll)(?=\s|$)/.test(className) ||
      /(?:^|\s)group\/scroll-root(?=\s|$)/.test(className);
    const scrollHeight = Number((node && node.scrollHeight) || 0);
    const clientHeight = Number((node && node.clientHeight) || 0);
    let overflowY = "";
    try {
      overflowY = win && typeof win.getComputedStyle === "function"
        ? String(win.getComputedStyle(node).overflowY || "").toLowerCase()
        : "";
    } catch (_error) {
      overflowY = "";
    }
    const isScrollableByLayout =
      scrollHeight > clientHeight + 2 && /^(auto|scroll|overlay)$/.test(overflowY);
    return hasScrollClass || isScrollableByLayout;
  }

  function cloneTurnForSnapshot(node) {
    const clone = node.cloneNode(true);
    const liveCodeNodes = listPreformattedCodeNodes(node);
    const clonedCodeNodes = listPreformattedCodeNodes(clone);
    for (let index = 0; index < Math.min(liveCodeNodes.length, clonedCodeNodes.length); index += 1) {
      clonedCodeNodes[index].textContent = extractCodeText(liveCodeNodes[index]);
    }
    return clone;
  }

  function listPreformattedCodeNodes(root) {
    return uniqueNodes(queryAll(root, "pre").map((pre) => queryOne(pre, "code") || pre));
  }

  function snapshotFingerprint(node) {
    const text = String((node && node.textContent) || "");
    const media = queryAll(node, "img")
      .map((image) => [attr(image, "src"), attr(image, "data-src"), attr(image, "alt")].join("\u0000"))
      .join("\u0001");
    // Math-source attributes (Gemini's data-math et al.) can be hydrated after the
    // first capture pass without changing the rendered text. Hash them too, or the
    // registry keeps a stale clone and the export loses the recovered TeX source.
    const math = queryAll(node, "[data-latex], [data-tex], [data-math], [data-math-source]")
      .map((el) => [attr(el, "data-latex"), attr(el, "data-tex"), attr(el, "data-math"), attr(el, "data-math-source")].join("\u0000"))
      .join("\u0001");
    return `${text.length}:${hashString(text)}:${media.length}:${hashString(media)}:${math.length}:${hashString(math)}`;
  }

  async function collectVirtualizedConversation(options = {}) {
    const doc = options.document;
    const win = options.window;
    const scroller = findConversationScroller(doc, win);
    if (!doc || !win || !scroller) {
      return {
        snapshots: [],
        stats: {
          didScroll: false,
          originalScrollTop: 0,
          finalScrollHeight: 0,
          passes: 0,
          snapshotCount: 0,
        },
      };
    }

    const delayMs = Number.isFinite(options.delayMs) ? options.delayMs : 220;
    const maxPasses = Number.isFinite(options.maxPasses) ? options.maxPasses : 80;
    const stableSteps = Number.isFinite(options.stableSteps) ? options.stableSteps : 2;
    const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
    const originalScrollTop = Number(scroller.scrollTop || 0);

    const registry = new Map();
    const nodeSignatures = new WeakMap();
    let nextSeq = 0;
    let revision = 0;

    const capture = () => {
      const turns = listConversationTurns(doc);
      for (const turn of turns) {
        if (!turn.signature) continue;
        const node = turn.node;
        if (!node || typeof node.cloneNode !== "function") continue;

        const previousSignature = nodeSignatures.get(node);
        if (
          previousSignature &&
          previousSignature !== turn.signature &&
          registry.has(previousSignature) &&
          !registry.has(turn.signature)
        ) {
          const moved = registry.get(previousSignature);
          registry.delete(previousSignature);
          moved.signature = turn.signature;
          registry.set(turn.signature, moved);
        }
        nodeSignatures.set(node, turn.signature);

        const fingerprint = snapshotFingerprint(node);
        const existing = registry.get(turn.signature);
        if (existing && existing.fingerprint === fingerprint) {
          continue;
        }

        let clone;
        try {
          clone = cloneTurnForSnapshot(node);
        } catch (_error) {
          continue;
        }

        if (existing) {
          existing.clone = clone;
          existing.role = turn.role || existing.role;
          existing.fingerprint = fingerprint;
        } else {
          registry.set(turn.signature, {
            signature: turn.signature,
            role: turn.role,
            clone,
            fingerprint,
            seq: nextSeq++,
          });
        }
        revision += 1;
      }
    };

    const report = (passes, phase) => {
      if (!onProgress) return;
      try {
        onProgress({
          passes,
          snapshotCount: registry.size,
          scrollHeight: Number(scroller.scrollHeight || 0),
          phase,
        });
      } catch (_error) {
        // swallow progress-listener errors so they cannot abort capture
      }
    };

    scrollTo(win, scroller, 0);
    try {
      await delay(delayMs);
      capture();
      report(0, "start");

      let lastHeight = Number(scroller.scrollHeight || 0);
      let stable = 0;
      let passes = 0;
      let lastSize = registry.size;
      let lastRevision = revision;
      const viewport = () => Number(scroller.clientHeight) || Number(win.innerHeight) || 800;

      for (; passes < maxPasses && stable < stableSteps;) {
        passes += 1;
        const currentTop = Number(scroller.scrollTop || 0);
        const totalHeight = Number(scroller.scrollHeight || 0);
        const step = Math.max(120, Math.floor(viewport() * 0.85));
        const nextTop = Math.min(currentTop + step, totalHeight);
        scrollTo(win, scroller, nextTop);
        await delay(delayMs);
        capture();
        report(passes, "scroll");

        const heightChanged = Number(scroller.scrollHeight || 0) !== lastHeight;
        const grew = registry.size > lastSize;
        const contentChanged = revision > lastRevision;
        const atBottom = Number(scroller.scrollTop || 0) + viewport() >= Number(scroller.scrollHeight || 0) - 2;

        if (!heightChanged && !grew && !contentChanged && atBottom) {
          stable += 1;
        } else {
          stable = 0;
        }

        lastHeight = Number(scroller.scrollHeight || 0);
        lastSize = registry.size;
        lastRevision = revision;

        if (atBottom && stable >= stableSteps) {
          break;
        }
      }

      scrollTo(win, scroller, Number(scroller.scrollHeight || 0));
      await delay(delayMs);
      capture();
      report(passes, "finalize");

      const snapshots = Array.from(registry.values()).sort((a, b) => a.seq - b.seq);

      const stats = {
        didScroll: true,
        originalScrollTop,
        finalScrollHeight: Number(scroller.scrollHeight || 0),
        passes,
        stablePasses: stable,
        snapshotCount: snapshots.length,
        // True when the pass cap stopped the scan before the bottom stabilized —
        // the caller should warn the user that messages may be missing.
        truncated: stable < stableSteps,
      };

      return { snapshots, stats };
    } finally {
      // Always put the user's scroll position back, even when capture fails midway.
      if (options.restorePosition) {
        scrollTo(win, scroller, originalScrollTop);
      }
    }
  }

  function scrollTo(win, scroller, top) {
    const target = Math.max(0, Number(top) || 0);
    const ownerDocument = scroller && scroller.ownerDocument;
    const isDocumentScroller =
      !ownerDocument ||
      scroller === ownerDocument.scrollingElement ||
      scroller === ownerDocument.documentElement ||
      scroller === ownerDocument.body;

    if (!isDocumentScroller) {
      if (typeof scroller.scrollTo === "function") {
        try {
          scroller.scrollTo({ left: 0, top: target, behavior: "auto" });
          return;
        } catch (_error) {
          // fall through to assigning scrollTop for minimal DOM implementations
        }
      }
      scroller.scrollTop = target;
      return;
    }

    if (win && typeof win.scrollTo === "function") {
      win.scrollTo(0, target);
    } else if (scroller) {
      scroller.scrollTop = target;
    }
  }

  function delay(ms) {
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function queryAll(root, selector) {
    if (!root || typeof root.querySelectorAll !== "function") {
      return [];
    }
    try {
      return Array.from(root.querySelectorAll(selector));
    } catch (_error) {
      return [];
    }
  }

  function queryOne(root, selector) {
    if (!root || typeof root.querySelector !== "function") {
      return null;
    }
    try {
      return root.querySelector(selector);
    } catch (_error) {
      return null;
    }
  }

  function attr(node, name) {
    return node && typeof node.getAttribute === "function" ? node.getAttribute(name) || "" : "";
  }

  function isRemovableNode(node, state) {
    if (ALWAYS_REMOVABLE_SELECTORS.some((selector) => matchesSelector(node, selector))) {
      return true;
    }
    const includeThinking = !!(state && state.includeThinking);
    if (!includeThinking && THINKING_REMOVABLE_SELECTORS.some((selector) => matchesSelector(node, selector))) {
      return true;
    }
    const tag = (node && node.localName ? node.localName : "").toLowerCase();
    const isInteractive = UI_AFFORDANCE_ELEMENT_TAGS.has(tag) || matchesSelector(node, "[role='button']");
    return isInteractive && isInsideUiAffordance(node);
  }

  function isInsideUiAffordance(node) {
    let current = node;
    let depth = 0;
    while (current && depth < 6) {
      if (UI_AFFORDANCE_CONTAINER_SELECTORS.some((selector) => matchesSelector(current, selector))) {
        return true;
      }
      current = current.parentElement;
      depth += 1;
    }
    return false;
  }

  function matchesSelector(node, selector) {
    if (!node || typeof node.matches !== "function") {
      return false;
    }
    try {
      return node.matches(selector);
    } catch (_error) {
      return false;
    }
  }

  function directChildren(node) {
    return Array.from(node.children || []);
  }

  function uniqueNodes(nodes) {
    const seen = new Set();
    const unique = [];
    for (const node of nodes) {
      if (seen.has(node)) {
        continue;
      }
      seen.add(node);
      unique.push(node);
    }
    return unique;
  }

  function hasSubstantiveContent(node) {
    return cleanInline(node && node.textContent).length > 0 || queryAll(node, "[data-latex], [data-tex], annotation[encoding*='tex']").length > 0;
  }

  function dedupeContained(nodes) {
    return nodes.filter((node, index) => !nodes.some((other, otherIndex) => otherIndex !== index && contains(other, node)));
  }

  function dedupeCandidates(candidates) {
    const unique = [];
    for (const candidate of candidates) {
      const existing = unique.find((item) => item.node === candidate.node || contains(item.node, candidate.node));
      if (!existing) {
        const wrappedExisting = unique.find((item) => contains(candidate.node, item.node));
        if (wrappedExisting) {
          if (!wrappedExisting.role && candidate.role) {
            wrappedExisting.role = candidate.role;
          }
          continue;
        }
        unique.push(candidate);
        continue;
      }
      if (!existing.role && candidate.role) {
        existing.role = candidate.role;
      }
    }
    return unique;
  }

  function contains(parent, child) {
    if (!parent || !child || parent === child) {
      return parent === child;
    }
    if (typeof parent.contains === "function") {
      return parent.contains(child);
    }
    let node = child.parentElement;
    while (node) {
      if (node === parent) {
        return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  function sortByDocumentOrder(candidates) {
    if (candidates.length < 2) {
      return candidates;
    }
    return candidates.slice().sort((left, right) => compareNodePosition(left.node, right.node));
  }

  function compareNodePosition(a, b) {
    if (a === b) return 0;
    if (!a || !b) return 0;
    if (typeof a.compareDocumentPosition === "function") {
      const result = a.compareDocumentPosition(b);
      // DOCUMENT_POSITION_FOLLOWING = 4 — b follows a (so a comes first).
      if (result & 4) return -1;
      // DOCUMENT_POSITION_PRECEDING = 2 — b precedes a.
      if (result & 2) return 1;
    }
    return 0;
  }

  const NBSP_RE = new RegExp(String.fromCharCode(0xa0), "g");
  const CTRL_RE = new RegExp("[" + String.fromCharCode(0) + "-" + String.fromCharCode(0x1f) + String.fromCharCode(0x7f) + "]+", "g");

  function normalizeText(value) {
    return String(value || "").replace(NBSP_RE, " ").replace(/[ \t\r\n]+/g, " ");
  }

  // cleanInline normalizes prose whitespace. It is intentionally aggressive about
  // collapsing indentation and runs of spaces, which is correct for paragraph text
  // produced from the DOM but would damage code/quote/list structure — callers must
  // not apply it to content that owns its own whitespace semantics.
  function cleanInline(value) {
    return String(value || "")
      .replace(NBSP_RE, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
  }

  // Message cleanup is line-aware so prose whitespace normalization never rewrites
  // fenced code, collides with user text, or removes meaningful code blank lines.
  function cleanMessageMarkdown(markdown) {
    const whitespaceCleaned = mapMarkdownOutsideFences(markdown, (line) =>
      stripLeadingSpaceBeforeHeading(line).replace(/[ \t]+$/g, ""),
    );
    return collapseBlankLinesOutsideFences(whitespaceCleaned).trim();
  }

  // Insignificant whitespace text nodes between block elements leak into
  // renderChildren output as leading spaces on the following block's line. For an
  // ATX heading that indentation is never meaningful, and once it accumulates past
  // three spaces (deeply nested source markup) Markdown would demote the heading to
  // an indented code block. Strip it — but only when a bare heading marker follows,
  // so blockquote (`>`) and list (`-`, `1.`) prefixes keep their structural indent.
  function stripLeadingSpaceBeforeHeading(line) {
    return line.replace(/^[ \t]+(#{1,6}(?:[ \t]|$))/, "$1");
  }

  function collapseBlankLinesOutsideFences(markdown) {
    const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
    const output = [];
    let fence = null;
    let blankRun = 0;

    for (const line of lines) {
      if (fence) {
        output.push(line);
        if (isFenceClosing(line, fence)) {
          fence = null;
          blankRun = 0;
        }
        continue;
      }

      const opening = readFenceOpening(line);
      if (opening) {
        fence = opening;
        blankRun = 0;
        output.push(line);
        continue;
      }

      if (line.length === 0) {
        blankRun += 1;
        if (blankRun === 1) {
          output.push(line);
        }
        continue;
      }

      blankRun = 0;
      output.push(line);
    }

    return output.join("\n");
  }

  function block(value) {
    const cleaned = cleanInline(value);
    return cleaned ? `${cleaned}\n\n` : "";
  }

  function wrapInline(marker, value) {
    const cleaned = cleanInline(value);
    return cleaned ? `${marker}${cleaned}${marker}` : "";
  }

  function normalizeTex(value) {
    return String(value || "").replace(NBSP_RE, " ").trim();
  }

  function firstNonEmpty(...values) {
    return values.find((value) => String(value || "").trim().length > 0) || "";
  }

  function normalizeExportedAt(value) {
    if (!value) {
      return new Date().toISOString();
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    return String(value);
  }

  function cleanTitle(title) {
    return cleanInline(title).replace(/\s+[-–—|]\s+(ChatGPT|Claude|Kimi|DeepSeek|Google Gemini|Gemini).*$/i, "") || "Conversation";
  }

  function titleCase(value) {
    return String(value || "")
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (letter) => letter.toUpperCase());
  }

  function sanitizeFilenameSegment(value) {
    const collapsed = String(value || "")
      .replace(NBSP_RE, " ")
      .replace(CTRL_RE, " ")
      .replace(/[<>:"/\\|?*]+/g, " ")
      .trim()
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "");
    return collapsed;
  }

  function toTimestamp(date) {
    const value = date instanceof Date ? date : new Date(date);
    return value.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  }

  function escapeLinkLabel(label) {
    return String(label || "").replace(/([\[\]])/g, "\\$1");
  }

  function escapeTableCell(value) {
    return String(value || "").replace(/\|/g, "\\|");
  }

  function uniqueStrings(values) {
    return [...new Set(values.filter(Boolean))];
  }

  function truncate(value, limit) {
    const text = String(value || "");
    return text.length > limit ? `${text.slice(0, limit - 1)}...` : text;
  }

  return {
    // Bumped whenever the core's behavior or API changes; the background worker
    // compares this against its expected version before deciding whether the
    // copy already injected in a tab is safe to reuse (scripts/check-extension.js
    // asserts the two stay in sync).
    __version: CORE_VERSION,
    collectVirtualizedConversation,
    createFilename,
    detectSite,
    extractConversation,
    listConversationTurns,
    serializeMarkdown,
  };
});
