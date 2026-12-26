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
  const COMMENT_NODE = 8;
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
    // ChatGPT's "Show more / Show less" expander on long user bubbles.
    "[data-testid*='collapsible-user-message-toggle']",
    // Kimi sticky headers inside code/table/preview blocks (language label, copy
    // and preview buttons) and its hidden markmap preview SVGs. Preview-capable
    // code blocks (Markdown/HTML/Mermaid) put the header under .markdown-code,
    // not .segment-code, so match the header class itself.
    ".sticky-release",
    ".markdown-preview-content",
    // DeepSeek's code block header (language label, Copy and Download buttons);
    // the fence reads the language from it before it is dropped.
    ".md-code-block-banner",
    // Gemini screen-reader-only labels ("You said" / "Gemini said").
    ".cdk-visually-hidden",
    // ChatGPT and Claude screen-reader-only turn labels ("You said:", "ChatGPT
    // said:", "Claude responded: …"). Rendered Markdown never puts a class on a
    // heading, so only page chrome matches.
    "h1.sr-only",
    "h2.sr-only",
    "h3.sr-only",
    "h4.sr-only",
    "h5.sr-only",
    "h6.sr-only",
    // Screen-reader copies of status text (Claude repeats each status label in one).
    ".sr-only[role='status']",
    // ChatGPT marks the UI inside a message that its own Copy leaves out (code
    // block headers, link icons).
    "[data-markdown-copy='exclude']",
    // Claude icons (e.g. the code block's Copy button) are icon-font glyphs:
    // private-use characters that would leak into the text as junk.
    "[data-cds='Icon']",
    // ChatGPT's "Give feedback" button, in the element right after a learning
    // module (2026-12).
    "[data-conversation-component='learning'] + div > button[data-slot='popover-trigger']",
    // ChatGPT's writing block (a reply shown as a document card, live 2026-12):
    // its header repeats the document's title as a button above the content.
    // Only the card's own header: a <header> inside the document body is content.
    "[data-oai-writing-block-surface] > div > header",
    // ChatGPT's suggested follow-up chips under a reply (live 2026-12), and the
    // hidden copy of them it lays out for sizing: invisible and aria-hidden,
    // so not content for anyone.
    "button[class*='group/suggested-followup']",
    "[aria-hidden='true'].invisible",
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
    // ChatGPT's agent activity ("Worked for 50s", "Analyzed" code runs): only the
    // header of each step has a hook. isRemovableNode strips the whole step
    // (isChatGptActivityStep); matching the header here also counts the step as
    // a thinking block when it is exported.
    "[class*='group/activity-header']",
    // Claude's turn status panel ("Searched the web, read 2 pages" and its steps).
    "[data-cds='TurnStatus']",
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
    // ChatGPT's Copy / Edit message buttons under a prompt.
    "[class*='turn-action-controls']",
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

  // Elements whose rendered Markdown is a block of its own. Used to keep blocks on
  // separate lines from adjacent inline content and to drop the insignificant
  // whitespace text nodes that source markup leaves between them.
  const BLOCK_TAGS = new Set([
    "address", "article", "aside", "blockquote", "code-block", "dd", "details", "div",
    "dl", "dt", "figcaption", "figure", "footer", "generated-file", "h1", "h2", "h3",
    "immersive-entry-chip",
    "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section",
    "summary", "table", "ul",
  ]);

  // <div>s a site shows inline: Kimi's citation tag after the sentence it cites.
  const INLINE_DIV_SELECTOR = ".pua-ref-renderer";

  const VISUAL_WRAP_CHAR_LIMIT = 4000;
  const MARKDOWN_MAX_HEADING_LEVEL = 6;
  const ROUND_HEADING_LEVEL = 2;
  const TURN_HEADING_LEVEL = ROUND_HEADING_LEVEL + 1;
  // Fenced code is rendered to an opaque placeholder line and spliced back in only
  // after all line-based cleanup and heading shifting, so those passes can never
  // rewrite code. The HTML parser drops NUL from text, so page content won't collide.
  const CODE_PLACEHOLDER_RE = /\u0000CODE(\d+)\u0000/;
  // <br> is emitted as this sentinel + newline and becomes a Markdown hard break
  // ("\" + newline) at the end, so a break at a block's edge can be dropped
  // without confusing it with a literal trailing backslash in the text.
  const HARD_BREAK = "\u0002";
  // Edge of an inline visual label; see finalizeVisualEdges.
  const VISUAL_EDGE = "\u0003";
  // Start of a generated link; see finalizeLinkMarks.
  const LINK_MARK = "\u0007";
  const CORE_VERSION = 19;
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
    // kimi.com (China), kimi.ai (global) and the older kimi.moonshot.cn serve the same app.
    if (host === "kimi.com" || host.endsWith(".kimi.com") || host === "kimi.ai" || host.endsWith(".kimi.ai") || host === "kimi.moonshot.cn") {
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
    // The HTML export lays out its own round and role labels, so its message
    // headings are always nested beneath them.
    const html = options.target === "html";
    const boldTurnLabels = !html && !!options.boldTurnLabels;
    const htmlTokens = html ? createHtmlTokens(options.htmlNonce) : null;
    const renderOptions = { includeThinking };
    const adapter = SITE_ADAPTERS[site.id] || SITE_ADAPTERS.chatgpt;
    const rawMessages = options.snapshots && options.snapshots.length > 0
      ? messagesFromSnapshots(options.snapshots, site, renderOptions)
      : shownTurns(adapter.listTurns(doc)).flatMap((turn) => adapter.refine(turn.node, turn.role, renderOptions));

    const filledMessages = fillUnknownRoles(rawMessages, warnings);
    const renderStats = { thinkingBlocks: 0, visuals: 0 };
    // Read from the site by the content script (src/site-content.js); absent
    // in tests and when nothing was read.
    const supplements = options.supplements && typeof options.supplements === "object" ? options.supplements : null;
    const supplementUsage = new Map();
    const contentBudget = { left: CONTENT_BUDGET_CHARS };
    const messages = filledMessages
      .map((message) => ({
        role: normalizeRole(message.role),
        markdown: renderMessageMarkdown(message, warnings, {
          includeThinking, boldTurnLabels, renderStats, siteId: site.id, htmlTokens, supplements, supplementUsage, contentBudget,
        }),
      }))
      .filter((message) => message.markdown.length > 0);

    if (messages.length === 0) {
      warnings.push("No chat messages were found on the page. The site layout may have changed.");
    }
    if (includeThinking && renderStats.thinkingBlocks === 0 && messages.length > 0) {
      // Claude and Gemini only put reasoning in the DOM while its panel is
      // expanded (current Gemini never does); say so instead of silently
      // exporting nothing for an option the user turned on.
      warnings.push(
        "\"Include thinking\" is on, but no thinking/reasoning content was found on the page. Expand the thinking panels before exporting; some sites do not expose it at all.",
      );
    }

    // The HTML export's warning depends on which visuals got a picture, which
    // only its renderer knows (src/html-export.js).
    if (renderStats.visuals > 0) {
      const one = renderStats.visuals === 1;
      if (!html) {
        warnings.push(
          one
            ? "1 inline visual (a chart, diagram or small app) was exported as a [Visual: ...] placeholder; Markdown cannot hold it."
            : `${renderStats.visuals} inline visuals (charts, diagrams or small apps) were exported as [Visual: ...] placeholders; Markdown cannot hold them.`,
        );
      }
    }

    // Cards whose content the export could not take from the site's data. Said
    // only when the content script tried (supplements given): without them the
    // cards are the labels the export always wrote.
    if (supplements && renderStats.contentMissing > 0) {
      const count = renderStats.contentMissing;
      const one = count === 1;
      const reason = supplements.unavailable
        ? `the export could not read the conversation's data from ${site.label}`
        : `${one ? "it was" : "they were"} not in the conversation's data in a form the export can follow`;
      warnings.push(one
        ? `1 artifact or file is exported as its name only (with its link where it has one): ${reason}.`
        : `${count} artifacts or files are exported as their names only (with their links where they have one): ${reason}.`);
    }
    if (supplements && renderStats.citationsUnlinked > 0) {
      const count = renderStats.citationsUnlinked;
      const reason = supplements.unavailable
        ? `the export could not read the conversation's data from ${site.label}`
        : "the page and the conversation's data do not say for certain which address belongs to which";
      warnings.push(count === 1
        ? `1 cited source is exported as its name only, without its link: ${reason}.`
        : `${count} cited sources are exported as their names only, without their links: ${reason}.`);
    }
    if (renderStats.contentTooLarge > 0) {
      const count = renderStats.contentTooLarge;
      warnings.push(count === 1
        ? "1 generated file is exported as its name only: it is larger than the export reads."
        : `${count} generated files are exported as their names only: they are larger than the export reads.`);
    }
    if (renderStats.contentTooLong > 0) {
      const count = renderStats.contentTooLong;
      warnings.push(count === 1
        ? "The content of 1 artifact or file was left out: it is more than 2 MB of text, the most the export keeps for one card."
        : `The content of ${count} artifacts or files was left out: each is more than 2 MB of text, the most the export keeps for one card.`);
    }
    if (renderStats.contentFailed > 0) {
      const count = renderStats.contentFailed;
      warnings.push(count === 1
        ? `1 generated file is exported as its name only: it could not be downloaded from ${site.label}.`
        : `${count} generated files are exported as their names only: they could not be downloaded from ${site.label}.`);
    }
    if (renderStats.contentOmitted > 0) {
      const count = renderStats.contentOmitted;
      warnings.push(count === 1
        ? "The content of 1 artifact or file was left out: the export's limit for the content of artifacts and files was reached."
        : `The content of ${count} artifacts or files was left out: the export's limit for the content of artifacts and files was reached.`);
    }

    // ChatGPT's 2026-10 layout has no stop-button test id; a reply being written
    // is a turn whose state is in_progress (the Stop label is localized).
    const hiddenPage = hiddenPageTest();
    if (queryAll(doc, "[data-is-streaming='true'], [data-testid='stop-button'], [data-talvt-turn-state='in_progress']")
      .some((node) => hiddenPage(node) !== "inactive")) {
      warnings.push("A response was still being generated when the export ran; the last message may be incomplete.");
    }

    if (options.captureStats && options.captureStats.passes != null) {
      const stats = options.captureStats;
      if (stats.truncated) {
        warnings.push("The scroll pass limit was reached before the end of the conversation, so the export may be incomplete. Try exporting again.");
      }
      if (stats.historyIncomplete) {
        warnings.push("Older messages were still loading when the scan moved on, so the beginning of the conversation may be missing. Try exporting again.");
      }
      if (stats.snapshotCount > 0 && stats.snapshotCount > messages.length * 2) {
        warnings.push(`Captured ${stats.snapshotCount} message snapshots but only ${messages.length} were rendered to Markdown; some may have been filtered as empty.`);
      }
    }

    return {
      site,
      url,
      title: cleanTitle(options.title || doc.title || "Conversation"),
      messages,
      warnings: uniqueStrings(aggregateSourceLessMathWarnings(warnings)),
      // Message headings are already nested for this label style (computed
      // while code was still opaque); serializeMarkdown must not re-derive them
      // from the final text, where code lines can look like headings.
      headingsNormalized: true,
      boldTurnLabels,
      // Only for target "html": the messages are an intermediate for
      // serializeHtml (src/html-export.js), not for serializeMarkdown.
      ...(html ? { target: "html", htmlTokens } : {}),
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
    const adapter = SITE_ADAPTERS[site.id] || SITE_ADAPTERS.chatgpt;
    const out = [];
    for (const snap of snapshots) {
      if (!snap || !snap.clone) continue;
      out.push(...adapter.refine(snap.clone, snap.role, renderOptions));
    }
    return out;
  }

  const CHATGPT_ROLE_SELECTOR = "[data-message-author-role]";

  // ChatGPT layout of 2026-10 (regular and temporary chats): no role attribute.
  // Each round is one [data-turn-key] block, keyed by the prompt's message id,
  // that holds the prompt, the agent activity, and the reply.
  const CHATGPT_ROUND_SELECTOR = "[data-turn-key]";
  const CHATGPT_USER_UNIT_SELECTOR = "[data-chatgpt-search-unit-key$=':user']";
  const CHATGPT_USER_BUBBLE_SELECTOR = "[data-user-message-bubble]";
  const CHATGPT_ASSISTANT_UNIT_SELECTOR = "[data-chatgpt-search-unit-key$=':assistant']";
  const CHATGPT_REPLY_SELECTOR = "[data-markdown-text-style]";
  const CHATGPT_ACTIVITY_HEADER_SELECTOR = "[class*='group/activity-header']";
  const CHATGPT_IMAGE_GALLERY_SELECTOR = "[data-testid='generated-image-gallery']";

  function listChatGptTurns(doc) {
    // A previous chat the page keeps (see shownTurns) may be in another
    // layout; the one on screen decides.
    const hiddenBy = hiddenPageTest();
    const roleNodes = queryAll(doc, CHATGPT_ROLE_SELECTOR).filter((node) => hiddenBy(node) !== "inactive");
    if (roleNodes.length === 0) {
      const rounds = listChatGptRounds(doc).filter((turn) => hiddenBy(turn.node) !== "inactive");
      if (rounds.length > 0) {
        return rounds;
      }
      return queryAll(doc, "article, [data-testid^='conversation-turn-']").map((node) => ({
        node,
        role: inferRole(node),
        signature: stableSignature(node, "msg") || textSignature(node, "msg"),
      })).filter((turn) => turn.signature);
    }
    // A role node inside another is part of that message. Checking ancestors
    // keeps this linear: the collector lists turns on every scroll pass, and a
    // long ChatGPT chat keeps all its turns in the DOM.
    return roleNodes
      .filter((node) => !(node.parentElement && closestWithin(node.parentElement, CHATGPT_ROLE_SELECTOR, null)))
      .map((node) => ({
        node,
        role: node.getAttribute("data-message-author-role") || null,
        signature: stableSignature(node, "msg") || innerStableSignature(node) || textSignature(node, "msg"),
      }))
      .filter((turn) => turn.signature);
  }

  // A wrapper without an id that holds exactly one identified message is that
  // message. Without its id, a wrapper reused for the next message would look
  // like one message still streaming, and the collector would overwrite it.
  function innerStableSignature(node) {
    const identified = new Set(queryAll(node, CHATGPT_ROLE_SELECTOR)
      .map((inner) => stableSignature(inner, "msg"))
      .filter(Boolean));
    return identified.size === 1 ? [...identified][0] : "";
  }

  function refineChatGptMessage(node, role) {
    return [{ node, role: role || null }];
  }

  function listChatGptRounds(doc) {
    const contentSelector = [
      CHATGPT_USER_UNIT_SELECTOR,
      CHATGPT_USER_BUBBLE_SELECTOR,
      CHATGPT_ASSISTANT_UNIT_SELECTOR,
      CHATGPT_REPLY_SELECTOR,
    ].join(", ");
    return queryAll(doc, CHATGPT_ROUND_SELECTOR)
      .filter((node) => !(node.parentElement && closestWithin(node.parentElement, CHATGPT_ROUND_SELECTOR, null)))
      .filter((node) => queryOne(node, contentSelector))
      .map((node) => {
        const key = attr(node, "data-turn-key").trim();
        return {
          node,
          role: "turn-pair",
          signature: key ? `pair:id:${key}` : textSignature(node, "pair"),
        };
      })
      .filter((turn) => turn.signature);
  }

  function refineChatGptTurn(node, role, renderOptions = {}) {
    return role === "turn-pair" ? splitChatGptRound(node, renderOptions) : refineChatGptMessage(node, role);
  }

  function splitChatGptRound(container, renderOptions = {}) {
    const messages = [];
    // The whole prompt unit, not just the bubble, so content shown beside the
    // bubble (attachments) is kept; its Copy / Edit buttons carry no text.
    const userUnits = dedupeContained(queryAll(container, CHATGPT_USER_UNIT_SELECTOR));
    const userNodes = userUnits.length > 0 ? userUnits : dedupeContained(queryAll(container, CHATGPT_USER_BUBBLE_SELECTOR));
    if (userNodes.length > 0) {
      messages.push({ nodes: userNodes, role: "user" });
    }

    const segments = [];
    if (renderOptions.includeThinking) {
      segments.push(...listChatGptActivitySteps(container));
    }
    // The whole reply unit, so content beside the Markdown body (a generated
    // image, a file card) is kept; without units, the Markdown bodies. A body
    // inside an activity step is part of that step, not the reply.
    const units = dedupeContained(queryAll(container, CHATGPT_ASSISTANT_UNIT_SELECTOR));
    let replies = units.length > 0
      ? units
      : dedupeContained(queryAll(container, CHATGPT_REPLY_SELECTOR)).filter((node) => !isInChatGptActivityStep(node, container));
    // A reply that is only generated images has neither: ChatGPT asking which
    // of two images the reader prefers (live 2026-12-03) shows them in its
    // response body beside the question and its buttons. The images are the
    // reply; the question is the site's.
    if (replies.length === 0) {
      replies = dedupeContained(queryAll(container, CHATGPT_IMAGE_GALLERY_SELECTOR))
        .filter((node) => !closestWithin(node, CHATGPT_USER_UNIT_SELECTOR, container));
    }
    segments.push(...replies.filter(hasSubstantiveContent));
    if (segments.length > 0) {
      messages.push({ nodes: dedupeContained(uniqueNodes(segments)).sort(compareNodePosition), role: "assistant" });
    }
    return messages;
  }

  // An activity step is the element holding a step header and its panel; only
  // the header has a hook, so recognise the step by that child.
  function isChatGptActivityStep(node) {
    return directChildren(node).some((child) => matchesSelector(child, CHATGPT_ACTIVITY_HEADER_SELECTOR));
  }

  function isInChatGptActivityStep(node, boundary) {
    for (let current = node.parentElement; current && current !== boundary; current = current.parentElement) {
      if (isChatGptActivityStep(current)) {
        return true;
      }
    }
    return false;
  }

  // One activity step is a header ("Analyzed") followed by its panel (the code
  // that ran and its result). A step showing only its header is collapsed, and
  // the label alone is not worth exporting.
  function listChatGptActivitySteps(container) {
    const outside = [CHATGPT_USER_UNIT_SELECTOR, CHATGPT_ASSISTANT_UNIT_SELECTOR, CHATGPT_REPLY_SELECTOR].join(", ");
    const steps = queryAll(container, CHATGPT_ACTIVITY_HEADER_SELECTOR)
      .filter((header) => !closestWithin(header, outside, container))
      .map((header) => header.parentElement)
      .filter((step) => step && step !== container && contains(container, step))
      .filter((step) => {
        const header = directChildren(step).find((child) => matchesSelector(child, CHATGPT_ACTIVITY_HEADER_SELECTOR));
        return header && cleanInline(step.textContent).length > cleanInline(header.textContent).length;
      });
    return dedupeContained(uniqueNodes(steps));
  }

  function listClaudeTurns(doc) {
    const pairs = uniqueNodes(queryAll(doc, CLAUDE_TURN_PAIR_SELECTORS));
    // An empty or placeholder wrapper must not hide a flat layout's messages:
    // use the pairs only when one of them yields a message with content (an
    // empty reply node is a placeholder). `some` stops at the first such pair,
    // so a real pair layout pays for one split per listing.
    const yieldsContent = (pair) =>
      splitClaudeTurn(pair).some((message) => (message.nodes || [message.node]).some(hasSubstantiveContent));
    if (pairs.some(yieldsContent)) {
      return pairs.map((node) => ({
        node,
        role: "turn-pair",
        signature: claudeTurnKeySignature(node) || textSignature(node, "pair"),
      })).filter((turn) => turn.signature);
    }

    const candidates = [];
    addCandidates(candidates, queryAll(doc, "[data-testid='user-message']"), "user");
    addCandidates(candidates, queryAll(doc, "[data-testid='assistant-message']"), "assistant");
    addCandidates(candidates, queryAll(doc, ".font-claude-response"), "assistant");
    addCandidates(candidates, queryAll(doc, "[data-is-streaming]"), "assistant");
    addCandidates(candidates, queryAll(doc, ".font-claude-message"), "assistant");
    addCandidates(
      candidates,
      // Buttons such as user-message-edit / user-message-retry are controls, not messages.
      queryAll(doc, "[data-testid*='message']").filter((node) => !matchesSelector(node, "button, [role='button']")),
      null,
      (node) => inferRole(node),
    );

    return sortByDocumentOrder(dedupeCandidates(candidates)).map((candidate) => ({
      node: candidate.node,
      role: candidate.role,
      signature: textSignature(candidate.node, candidate.role || "msg"),
    })).filter((turn) => turn.signature);
  }

  function refineClaudeMessage(node, role, renderOptions = {}) {
    if (role === "turn-pair") {
      return splitClaudeTurn(node, renderOptions);
    }
    // A flat-layout reply goes through the same segment picker as a turn pair:
    // the generic content lookup would take the first Markdown block, which can
    // be the one inside an expanded thinking/status panel.
    if (normalizeRole(role) === "Assistant") {
      const rootSelector = ".font-claude-response, [data-is-streaming]";
      if (matchesSelector(node, rootSelector) || queryOne(node, rootSelector)) {
        const nodes = findClaudeAssistantContentNodes(node, renderOptions);
        if (nodes.length > 0) {
          return [{ nodes, role }];
        }
      }
    }
    return refineChatGptMessage(node, role);
  }

  const CLAUDE_TURN_PAIR_SELECTORS = [
    "[data-test-render-count]",
    "[data-testid='conversation-turn']",
    "[data-testid^='conversation-turn-']",
    "[data-testid='turn']",
    // Layout of 2026-10: one transcript row per message rather than per pair;
    // splitClaudeTurn yields the single message such a row holds.
    "[data-testid='transcript-row']",
  ].join(", ");

  // Rows of the 2026-10 layout carry the message id as data-turn-key (the reply's
  // key is the prompt's plus "-hub-reply"), which outlives re-renders.
  function claudeTurnKeySignature(node) {
    const keyed = matchesSelector(node, "[data-turn-key]") ? node : queryOne(node, "[data-turn-key]");
    const key = attr(keyed, "data-turn-key").trim();
    return key ? `pair:id:${key}` : "";
  }

  // Shared by the live and snapshot paths. File attachments render as chips next
  // to (not inside) the user bubble, so collect them from the turn container.
  function splitClaudeTurn(container, renderOptions = {}) {
    const messages = [];
    const userNode = queryOne(container, "[data-testid='user-message'], .font-user-message");
    if (userNode) {
      const attachments = queryAll(container, CLAUDE_ATTACHMENT_SELECTOR).filter(
        (chip) => !closestWithin(chip, ".font-claude-response, [data-is-streaming]", container),
      );
      messages.push({ nodes: [...attachments, userNode], role: "user" });
    }
    const assistantNodes = findClaudeAssistantContentNodes(container, renderOptions);
    if (assistantNodes.length > 0) {
      messages.push({ nodes: assistantNodes, role: "assistant" });
    }
    return messages;
  }

  const CLAUDE_ATTACHMENT_SELECTOR = "[data-testid='file-thumbnail']";
  const CLAUDE_ARTIFACT_SELECTOR = "[class*='group/artifact-block']";

  // A file chip names the file in its heading; an image chip (2026-12) shows
  // only a thumbnail and names it in its label, followed by the file type
  // ("icon-128.png, PNG").
  function claudeAttachmentName(node) {
    const heading = queryOne(node, "h3");
    const fromHeading = heading ? cleanInline(heading.textContent || "") : "";
    const fromLabel = cleanInline(attr(node, "aria-label").replace(/,\s*[A-Za-z0-9]{1,8}\s*$/, ""));
    return fromHeading || fromLabel || cleanInline(node.textContent || "") || "file";
  }

  function findClaudeAssistantContentNodes(container, renderOptions = {}) {
    // Artifact cards sit beside the Markdown segments; their content lives in a
    // side panel that is not in the conversation DOM, so keep a placeholder in
    // document order rather than dropping all trace of the deliverable.
    // An expanded thinking/status panel holds Markdown blocks of its own (live
    // 2026-12); they belong to the panel, which is exported only with thinking on.
    const proseSegments = dedupeContained(
      uniqueNodes(
        queryAll(
          container,
          [
            ".font-claude-response .standard-markdown",
            "[data-is-streaming] .standard-markdown",
            `.font-claude-response ${CLAUDE_ARTIFACT_SELECTOR}`,
            `[data-is-streaming] ${CLAUDE_ARTIFACT_SELECTOR}`,
            // 2026-12 artifact and file cards, beside the Markdown segments.
            ...CLAUDE_CARD_SELECTOR.split(", ").flatMap((selector) => [
              `.font-claude-response ${selector}`,
              `[data-is-streaming] ${selector}`,
            ]),
          ].join(", "),
        ),
      ).filter(
        (segment) => hasSubstantiveContent(segment) &&
          !closestWithin(segment.parentElement, THINKING_REMOVABLE_SELECTORS.join(", "), container),
      ),
    );
    // Inline visuals (2026-12) sit between the Markdown segments. They join the
    // segment list only beside real segments: a reply without them falls back to
    // its response root below, which keeps both its prose and its visuals. A row
    // inside a status or thinking panel belongs to that panel.
    const appRows = proseSegments.length === 0
      ? []
      : queryAll(container, `.font-claude-response ${CLAUDE_APP_ROW_SELECTOR}, [data-is-streaming] ${CLAUDE_APP_ROW_SELECTOR}`).filter(
        (row) => !closestWithin(row.parentElement, THINKING_REMOVABLE_SELECTORS.join(", "), container),
      );
    const markdownSegments = dedupeContained(uniqueNodes([...proseSegments, ...appRows])).sort(compareNodePosition);
    const isSegmentContent = (node) => matchesSelector(node, CLAUDE_APP_ROW_SELECTOR) || hasSubstantiveContent(node);

    // The response root(s): the flat layout hands over the root itself, and a
    // transcript row can hold more than one.
    const rootSelector = ".font-claude-response, [data-is-streaming]";
    const responseRoots = matchesSelector(container, rootSelector) ? [container] : dedupeContained(queryAll(container, rootSelector));

    if (renderOptions.includeThinking) {
      if (markdownSegments.length === 0 && responseRoots.length > 0) {
        return [responseRoots[0]];
      }
      // Every root's panels: the answer segments above leave out the Markdown
      // inside them, so a panel missed here would be missing altogether.
      const thinkingSegments = (responseRoots.length > 0 ? responseRoots : [container])
        .flatMap((root) => queryAll(root, THINKING_REMOVABLE_SELECTORS.join(", ")));
      const allSegments = dedupeContained(
        uniqueNodes([...markdownSegments, ...thinkingSegments]).filter(isSegmentContent),
      );
      if (allSegments.length > 0) {
        return allSegments.slice().sort(compareNodePosition);
      }
    }

    if (markdownSegments.length > 0) {
      return markdownSegments;
    }

    return responseRoots.length > 0 ? [responseRoots[0]] : [];
  }

  // Kimi (kimi.com): flat list of .chat-content-item-{user,assistant} items keyed by
  // data-archer-id. Class names are the stable surface; data-v-* attributes are Vue
  // scoped-style hashes that change per build and must not be selected on.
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

  const KIMI_PANEL_SELECTOR = ".toolcall-container, .thinking-container";

  function refineKimiMessage(node, role, renderOptions = {}) {
    if (role === "user") {
      const text = queryOne(node, ".user-content") || node;
      // Uploaded files sit in an .attachment-list above the prompt text.
      const attachments = text === node ? [] : queryAll(node, ".attachment-list").filter((list) => !contains(text, list));
      return [attachments.length > 0 ? { nodes: [...attachments, text], role: "user" } : { node: text, role: "user" }];
    }
    const segments = [];
    if (renderOptions.includeThinking) {
      segments.push(...queryAll(node, ".thinking-container .toolcall-content .markdown"));
    }
    // The answer is every outermost .markdown outside the reasoning and tool
    // panels: a direct child of .segment-content-box in the older layout, under
    // .toolcall-rollup__tail-in since 2026-12. An expanded panel holds a
    // .markdown of its own, which must not stand in for the answer.
    segments.push(
      ...queryAll(node, ".markdown").filter(
        (markdown) =>
          !closestWithin(markdown, KIMI_PANEL_SELECTOR, node) &&
          !(markdown.parentElement && closestWithin(markdown.parentElement, ".markdown", node)),
      ),
    );
    const substantive = uniqueNodes(segments).filter(hasSubstantiveContent).sort(compareNodePosition);
    if (substantive.length === 0) {
      return [{ node: queryOne(node, ".segment-content-box") || node, role: "assistant" }];
    }
    return [{ nodes: substantive, role: "assistant" }];
  }

  // DeepSeek (chat.deepseek.com): virtualized list where each .ds-message holds one
  // message. Assistant messages carry .ds-assistant-message-main-content; user
  // messages are unmarked plain text. No stable message ids — only the positional
  // data-virtual-list-item-key on the wrapper.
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

  function refineGeminiMessage(node, role, renderOptions = {}) {
    return role === "turn-pair" ? splitGeminiTurnPair(node, renderOptions) : refineChatGptMessage(node, role);
  }

  function splitGeminiTurnPair(container, renderOptions = {}) {
    const messages = [];
    const userContent = queryOne(container, "user-query .query-text") || queryOne(container, "user-query");
    if (userContent) {
      // Uploaded files are previews above the prompt text, outside .query-text.
      const files = queryAll(container, "user-query user-query-file-preview").filter((file) => !contains(userContent, file));
      messages.push(files.length > 0 ? { nodes: [...files, userContent], role: "user" } : { node: userContent, role: "user" });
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

  const SITE_ADAPTERS = {
    chatgpt: { listTurns: listChatGptTurns, refine: refineChatGptTurn },
    claude: { listTurns: listClaudeTurns, refine: refineClaudeMessage },
    kimi: { listTurns: listKimiTurns, refine: refineKimiMessage },
    deepseek: { listTurns: listDeepseekTurns, refine: refineDeepseekMessage },
    gemini: { listTurns: listGeminiTurnPairs, refine: refineGeminiMessage },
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
    const state = {
      warnings,
      includeThinking: !!renderOptions.includeThinking,
      renderStats: renderOptions.renderStats || { thinkingBlocks: 0, visuals: 0 },
      siteId: renderOptions.siteId || "",
      codeBlocks: [],
      // User turns are plain text the site shows with white-space: pre-wrap; their
      // newlines and indentation are content, and the text is Markdown source as
      // typed, so it is emitted verbatim rather than escaped.
      preserveWhitespace: String(message.role || "").toLowerCase() === "user",
      // The message's role; preserveWhitespace also turns on inside a reply's
      // pre-wrap text.
      userTurn: String(message.role || "").toLowerCase() === "user",
      inTable: false,
      htmlTokens: renderOptions.htmlTokens || null,
      // What the site's conversation data adds to the cards (see
      // renderContentBlock), and which of it the conversation used so far.
      supplements: renderOptions.supplements || null,
      supplementUsage: renderOptions.supplementUsage || null,
      contentBudget: renderOptions.contentBudget || null,
    };
    const refined = Boolean(message.nodes && message.nodes.length > 0);
    const nodes = refined ? message.nodes : [message.node];
    // The HTML export shows a prompt as the text it is, so none of the Markdown
    // repairs apply: no heading shift, no closing fence, no blank-line folding,
    // and a line break is just a newline.
    const verbatim = Boolean(state.htmlTokens && state.preserveWhitespace);
    const body = nodes
      .map((node) => {
        if (!node) {
          return "";
        }
        // Per-site refiners already hand over exact content segments; only the
        // generic single-node path needs to search for the content container.
        const contentNode = refined ? node : findContentNode(node);
        // findContentNode can select a descendant of a stripped container (e.g. a
        // .markdown nested inside a thinking block), bypassing the per-node removal
        // check in nodeToMarkdown. Honor removability along the whole ancestor
        // chain so stripped reasoning cannot leak back in through this shortcut.
        if (isRemovableWithin(contentNode, node, state)) {
          return "";
        }
        // A segment taken from inside a thinking container (Kimi's and DeepSeek's
        // reasoning text) is quoted as a whole; a thinking element met while
        // rendering is quoted by nodeToMarkdown.
        const thinkingSegment = state.includeThinking && !state.inThinking &&
          !isThinkingNode(contentNode) && Boolean(closestWithin(contentNode, THINKING_REMOVABLE_SELECTORS.join(", "), null));
        const rendered = nodeToMarkdown(contentNode, thinkingSegment ? { ...state, inThinking: true } : state);
        const markdown = verbatim ? rendered.replace(/^(?:[ \t]*\n)+|\s+$/g, "") : cleanMessageMarkdown(rendered);
        if (markdown && thinkingSegment) {
          state.renderStats.thinkingBlocks += 1;
          return quoteThinking(markdown).trim();
        }
        return markdown;
      })
      .filter(Boolean)
      .join("\n\n");
    if (verbatim) {
      const text = finalizeLinkMarks(finalizeVisualEdges(body.replace(/\u0002/g, "")));
      return expandCodePlaceholders(expandInlineCode(text, state.codeBlocks), state.codeBlocks).replace(/^(?:[ \t]*\n)+|\s+$/g, "");
    }
    // Code is still opaque here, so heading detection only ever sees prose.
    const thinkingLabel = state.htmlTokens ? `${state.htmlTokens.prefix}hx` : "**Thinking**";
    const nested = normalizeMessageHeadings(closeUnterminatedFence(finalizeThinkingQuotes(body, thinkingLabel)), renderOptions.boldTurnLabels);
    // Trim blank lines only: leading spaces of verbatim user text are content.
    const assembled = finalizeLinkMarks(finalizeVisualEdges(finalizeHardBreaks(nested))).replace(/\u0005/g, "    ");
    return expandCodePlaceholders(expandInlineCode(assembled, state.codeBlocks), state.codeBlocks).replace(/^(?:[ \t]*\n)+|\s+$/g, "");
  }

  // With Include thinking on, reasoning is set apart from the answer as a quote
  // headed "Thinking" (user's choice, 2026-12). The label is a sentinel until
  // the message is assembled, so thinking quotes in a row merge into one and
  // page text that reads "**Thinking**" is never taken for a label.
  const THINKING_LABEL = "\u0004THINKING\u0004";

  function quoteThinking(markdown) {
    const body = cleanMessageMarkdown(markdown);
    if (!body.trim()) {
      return "";
    }
    const lines = [THINKING_LABEL, "", ...body.split("\n")];
    return `\n\n${lines.map((line) => (line ? `> ${line}` : ">")).join("\n")}\n\n`;
  }

  function finalizeThinkingQuotes(markdown, labelText = "**Thinking**") {
    const label = `> ${THINKING_LABEL}`;
    const lines = String(markdown || "").split("\n");
    const out = [];
    // What the last non-blank line belonged to: "thinking", "quote" or "text".
    let block = "text";
    let previousBlank = true;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line === label) {
        if (block === "thinking") {
          // Only blank lines since the last thinking quote: continue it.
          while (out.length > 0 && out[out.length - 1].trim() === "") {
            out.pop();
          }
          out.push(">");
          if (lines[index + 1] === ">") {
            index += 1;
          }
        } else {
          out.push(`> ${labelText}`);
        }
        block = "thinking";
        previousBlank = false;
        continue;
      }
      if (line.trim() === "") {
        out.push(line);
        previousBlank = true;
        continue;
      }
      if (/^>/.test(line)) {
        if (previousBlank) {
          block = "quote";
        }
      } else {
        block = "text";
      }
      previousBlank = false;
      out.push(line);
    }
    // A thinking quote nested in a list item or a quote keeps its prefix and
    // gets its label where it stands; it is not merged.
    return out.join("\n").split(THINKING_LABEL).join(labelText);
  }

  // Verbatim user text can open a fence it never closes (a truncated paste);
  // left open, it would swallow every later turn of the export into code.
  function closeUnterminatedFence(markdown) {
    let fence = null;
    for (const line of String(markdown || "").split("\n")) {
      if (fence) {
        if (isFenceClosing(line, fence)) {
          fence = null;
        }
      } else {
        fence = readFenceOpening(line);
      }
    }
    // Close it inside the same container (blockquote / list item) it opened in.
    return fence ? `${markdown}\n${fence.prefix}${fence.character.repeat(fence.length)}` : markdown;
  }

  // Two inline visual labels that touch get one space between them, as does a
  // label that touches a word ("Inline<iframe>tail"); every other edge marker
  // disappears.
  function finalizeVisualEdges(markdown) {
    return String(markdown || "")
      .replace(/\u0003\u0003/g, " ")
      .replace(/([\p{L}\p{N}])\u0003/gu, "$1 ")
      .replace(/\u0003([\p{L}\p{N}])/gu, " $1")
      .replace(/\u0003/g, "");
  }

  function finalizeHardBreaks(markdown) {
    return String(markdown || "")
      .replace(/\u0002[ \t]*(?=\n[ \t>]*\S)/g, "\\")
      .replace(/\u0002/g, "");
  }

  // Replace each placeholder line with its fenced block. The placeholder line's
  // prefix (list indentation and/or blockquote markers) is repeated on every
  // line of the block so the code stays inside its container.
  function expandCodePlaceholders(markdown, codeBlocks) {
    if (!codeBlocks || codeBlocks.length === 0) {
      return markdown;
    }
    return String(markdown || "")
      .split("\n")
      .map((line) => {
        const match = CODE_PLACEHOLDER_RE.exec(line);
        if (!match) {
          return line;
        }
        const block = codeBlocks[Number(match[1])];
        if (block == null) {
          return line.replace(CODE_PLACEHOLDER_RE, "");
        }
        const prefix = line.slice(0, match.index);
        // A list marker on the placeholder line becomes plain indentation on the
        // following lines; blockquote markers repeat as-is.
        const continuation = prefix.replace(/[-+*]|\d+[.)]/g, (marker) => " ".repeat(marker.length));
        return block
          .split("\n")
          .map((codeLine, index) => {
            const lead = index === 0 ? prefix : continuation;
            return codeLine.length === 0 ? lead.replace(/[ \t]+$/, "") : `${lead}${codeLine}`;
          })
          .join("\n");
      })
      .join("\n");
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
      if (state.preserveWhitespace) {
        return String(node.nodeValue || "").replace(NBSP_RE, " ").replace(/\r\n?/g, "\n");
      }
      // Gemini wraps cited text in private-use marker pairs (U+E00x...U+E80x,
      // live 2026-12): junk without its font. Only those ranges, only on Gemini:
      // elsewhere a private-use character can be meant (a terminal-font glyph).
      const text = state.siteId === "gemini" ? normalizeText(node.nodeValue).replace(GEMINI_MARKER_RE, "") : normalizeText(node.nodeValue);
      return escapeMarkdownText(text, () => isAtLineStart(node));
    }
    if (node.nodeType !== ELEMENT_NODE) {
      return renderChildren(node, state);
    }
    if (isRemovableNode(node, state)) {
      return "";
    }
    if (isCodeLanguageLabel(node) || isRedundantLanguageLabel(node)) {
      return "";
    }
    if (state.includeThinking && !state.inThinking && (isThinkingNode(node) || isChatGptActivityStep(node)) && hasSubstantiveContent(node)) {
      state.renderStats.thinkingBlocks += 1;
      return quoteThinking(nodeToMarkdown(node, { ...state, inThinking: true }));
    }
    if (!state.preserveWhitespace && isWhitespacePreserving(node)) {
      return nodeToMarkdown(node, { ...state, preserveWhitespace: true });
    }

    const math = readMath(node, state);
    if (math) {
      return math.tex
        ? formatMath(math.tex, math.display, state)
        : escapeMarkdownText(normalizeText(math.fallbackText || ""), () => false);
    }

    if (isGeminiDocumentChip(node)) {
      return renderGeminiDocument(node, state);
    }
    const visual = describeVisual(node);
    if (visual) {
      return visual === VISUAL_SKIP ? "" : renderVisual(visual, state, node);
    }

    const tag = node.localName || node.tagName.toLowerCase();
    const className = String(node.className || "");
    // Gemini renders each line of a user prompt as its own p.query-text-line;
    // blank lines are <br>-only. The 2026-07 layout padded each line with one
    // template space (a text node right in the <p>); the 2026-12 layout wraps
    // the text in a <span> with no padding, so its leading spaces are the
    // user's own indentation and must stay.
    if (tag === "p" && /(^|\s)query-text-line(\s|$)/.test(className)) {
      let line = renderChildren(node, { ...state, preserveWhitespace: true }).replace(/\n/g, "");
      const first = Array.from(node.childNodes || []).find((child) => child.nodeType !== COMMENT_NODE);
      // A whitespace-only first node is dropped by the renderer already; taking
      // a space off the user's text after it would eat real indentation.
      if (first && first.nodeType === TEXT_NODE && /^ /.test(first.nodeValue || "") && /\S/.test(first.nodeValue || "")) {
        line = line.replace(/^ /, "");
      }
      return `${line.replace(/\s+$/, "")}\n`;
    }
    // A prompt line typed as "1. text" becomes a one-item list in Gemini's
    // editor (live 2026-12); it is still one line of the prompt, not a block.
    if ((tag === "ol" || tag === "ul") && /(^|\s)query-(?:numbered|bulleted)-list(\s|$)/.test(className)) {
      let number = Number.parseInt(attr(node, "start"), 10);
      if (!Number.isFinite(number)) number = 1;
      return directChildren(node)
        .filter((item) => item.localName === "li")
        .map((item) => {
          const text = renderChildren(item, { ...state, preserveWhitespace: true }).replace(/\n/g, "").replace(/\s+$/, "");
          const marker = tag === "ol" ? `${number++}.` : "-";
          return `${marker} ${text}\n`;
        })
        .join("");
    }
    // Kimi renders prose paragraphs as <div class="paragraph"> instead of <p>;
    // treat them as blocks so consecutive paragraphs don't merge into one line.
    if (tag === "div" && /(^|\s)paragraph(\s|$)/.test(className)) {
      return renderParagraph(node, state);
    }
    if (matchesSelector(node, CLAUDE_ATTACHMENT_SELECTOR)) {
      return `[Attachment: ${escapeLinkLabel(claudeAttachmentName(node))}]\n\n`;
    }
    if (matchesSelector(node, CLAUDE_ARTIFACT_SELECTOR)) {
      return renderClaudeArtifact(node);
    }
    if (state.siteId === "claude" && !state.userTurn && matchesSelector(node, CLAUDE_CARD_SELECTOR) &&
      queryOne(node, "[data-opens-artifact], [data-testid='file-card-open']")) {
      return renderClaudeCard(node, state);
    }
    // ChatGPT (2026-10 layout) renders fenced code as a block holding a header
    // (language label and Copy button) and a bare <code>, with no <pre>.
    if (matchesSelector(node, CHATGPT_CODE_BLOCK_SELECTOR)) {
      return renderCodeBlock(node, state);
    }
    if (matchesSelector(node, CHATGPT_CITATION_SELECTOR)) {
      return renderCitationChip(node);
    }
    if (isChatGptSourceChip(node)) {
      return renderChatGptSourceChip(node, state);
    }
    if (isChatGptCheckRow(node)) {
      return renderChatGptCheckRow(node, state);
    }
    const fileCard = state.siteId === "chatgpt" ? chatGptFileCardName(node) : "";
    if (fileCard) {
      // A prompt shown verbatim (HTML export) takes the name as it is; elsewhere
      // it is Markdown text, where a prompt keeps its own characters and a reply
      // escapes them (an underscore pair would turn into emphasis).
      if (!state.userTurn) {
        return renderChatGptGeneratedFile(node, state, fileCard);
      }
      const name = state.htmlTokens ? fileCard : escapeLinkLabel(fileCard);
      return `\n[Attachment: ${name}]\n\n`;
    }
    if (matchesSelector(node, ".chat-content-item-user .attachment-list")) {
      return renderKimiAttachments(node);
    }
    // Kimi's citation wrapper is a <div> shown inline after the sentence it cites.
    if (matchesSelector(node, ".pua-ref-renderer")) {
      const cite = cleanInline(renderChildren(node, state));
      return cite ? ` ${cite}` : "";
    }
    // Kimi (live 2026-12) splits a table into a sticky header table and a body
    // table; rendered separately they would make two broken Markdown tables.
    if (matchesSelector(node, ".markdown-table")) {
      const header = queryOne(node, "table.header-table");
      const body = queryOne(node, "table.body-table");
      if (header && body) {
        const merged = body.cloneNode(true);
        const headRows = queryAll(header, "tr");
        // A body that repeats the header in its own <thead> needs no second copy.
        if (headRows.length > 0 && !queryOne(merged, "thead") && node.ownerDocument) {
          const head = node.ownerDocument.createElement("thead");
          for (const row of headRows) {
            head.appendChild(row.cloneNode(true));
          }
          merged.insertBefore(head, merged.firstChild);
        }
        return renderTable(merged, state);
      }
    }
    // DeepSeek's citation chip (inside its source link) holds an invisible "-"
    // spacer and the source number; the link's aria-label is the number alone.
    // Bracketed, so adjacent chips read [1][26] rather than 126.
    if (matchesSelector(node, ".ds-markdown-cite")) {
      const link = typeof node.closest === "function" ? node.closest("a") : null;
      const number = cleanInline(attr(link, "aria-label")) || cleanInline(node.textContent || "").replace(/^-\s*/, "");
      return number ? `[${number}]` : "";
    }
    if (matchesSelector(node, CLAUDE_STATUS_DETAIL_SELECTOR)) {
      const detail = cleanInline(renderChildren(node, state));
      return detail ? `: ${detail}` : "";
    }
    switch (tag) {
      case "br":
        if (state.preserveWhitespace) return "\n";
        // A hard break; a bare newline would be a soft break that renderers join.
        return state.inTable ? tableLineBreak(state) : `${HARD_BREAK}\n`;
      case "hr":
        return "\n\n---\n\n";
      case "p":
        return renderParagraph(node, state);
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        return renderHeading(node, state, Number(tag.slice(1)));
      case "pre":
        return renderCodeBlock(node, state);
      case "code-block":
        // Gemini wraps fenced code in a custom <code-block> element holding a
        // .code-block-decoration header (language label + copy/download buttons)
        // and a plain <code> body — render it as a fenced block, not inline code.
        return renderCodeBlock(node, state);
      case "user-query-file-preview":
        return renderGeminiFilePreview(node);
      case "generated-file":
        // Gemini attachment card for a file it generated. Not interactive chrome:
        // the filename is substantive, so keep a stable placeholder and drop only
        // the Open/Download button inside.
        return renderGeneratedFile(node);
      case "code":
        return renderInlineCode(node.textContent, state);
      case "ul":
        return renderList(node, state, false);
      case "ol":
        return renderList(node, state, true);
      case "li":
        return cleanListItem(renderChildren(node, state), 2);
      case "blockquote":
        return renderBlockquote(node, state);
      case "a":
        return renderLink(node, state);
      case "img":
        return renderImage(node, state);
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
        return wrapInline("**", renderChildren(node, state), state, "strong");
      case "em":
      case "i":
        return wrapInline("*", renderChildren(node, state), state, "em");
      case "del":
      case "s":
      case "strike":
        return wrapInline("~~", renderChildren(node, state), state, "del");
      case "sup":
      case "sub": {
        // Markdown has no sub/superscript; the inline HTML tag is the portable form.
        const inner = cleanInline(renderChildren(node, state));
        if (!inner) {
          return "";
        }
        // The HTML export's Markdown allows no raw HTML; a pair never straddles a
        // blank line (two blocks).
        if (state.htmlTokens && /\n[ \t]*\n/.test(inner)) {
          return inner;
        }
        const [open, close] = state.htmlTokens ? htmlTagTokens(state, tag) : [`<${tag}>`, `</${tag}>`];
        return `${open}${inner}${close}`;
      }
      case "input":
        // Task-list checkboxes; any other form control carries no content.
        return attr(node, "type").toLowerCase() === "checkbox"
          ? (node.checked || node.hasAttribute("checked") ? "[x] " : "[ ] ")
          : "";
      case "details":
        return `${renderChildren(node, state).trim()}\n\n`;
      case "summary": {
        const summary = cleanInline(renderChildren(node, state));
        return summary ? `**${summary}**\n\n` : "";
      }
      default:
        return renderChildren(node, state);
    }
  }

  // Concatenate child output, keeping block-level children on lines of their own
  // and dropping the whitespace-only text nodes that source markup leaves between
  // blocks (they would otherwise leak as stray indentation or merged lines).
  function renderChildren(node, state) {
    let output = "";
    let previousWasBlock = false;
    for (const child of Array.from(node.childNodes || [])) {
      if (child.nodeType === TEXT_NODE && isInterBlockWhitespace(child)) {
        continue;
      }
      const markdown = nodeToMarkdown(child, state);
      if (!markdown) {
        continue;
      }
      const isBlock = isBlockElement(child);
      if ((isBlock || previousWasBlock) && output && !output.endsWith("\n")) {
        // A nested list directly after an item's inline text stays tight.
        const isNestedList = node.localName === "li" && (child.localName === "ul" || child.localName === "ol");
        output += state.preserveWhitespace || isNestedList ? "\n" : "\n\n";
      }
      output += markdown;
      previousWasBlock = isBlock;
    }
    return output;
  }

  function renderParagraph(node, state) {
    const text = renderChildren(node, state);
    if (state.preserveWhitespace) {
      // Keep interior newlines and indentation; only trim the block's edges.
      const trimmed = text.replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");
      return trimmed ? `${trimmed}\n\n` : "";
    }
    return block(text);
  }

  const CHATGPT_CODE_BLOCK_SELECTOR = "[data-markdown-copy='code-block']";
  const CHATGPT_CITATION_SELECTOR = "[data-testid='chatgpt-citation']";
  // A Claude status step shows a label ("Searched the web") and, beside it, a
  // detail (the query, or the page it read); keep them apart in the text.
  const CLAUDE_STATUS_DETAIL_SELECTOR = "[data-cds='TurnStatus'] [id$='-meta']";

  // ChatGPT's file card (live 2026-12): a preview button whose label names the
  // file ("Open preview of notes.md", localized), the name in a titled span,
  // then a kind label ("Document") and an "Open file" action. The file name is
  // the content; the labels would otherwise run into it ("notes.mdDocument").
  // Only a card: an empty preview button whose label holds the name with an
  // action around it (the name comes first in some languages), no block
  // content, and little text beyond the name (a kind label and the actions),
  // so a paragraph or code block that happens to hold a labelled button is
  // never taken for one.
  function chatGptFileCardName(node) {
    const button = directChildren(node).find((child) => child.localName === "button" && attr(child, "aria-label"));
    if (!button || cleanInline(button.textContent || "").length > 0) {
      return "";
    }
    const blocks = "p, pre, code, table, ul, ol, li, td, th, blockquote, h1, h2, h3, h4, h5, h6, iframe, canvas, img";
    if (matchesSelector(node, blocks) || queryOne(node, blocks)) {
      return "";
    }
    const titled = queryOne(node, "span[title]");
    const name = titled ? cleanInline(attr(titled, "title")) : "";
    const label = cleanInline(attr(button, "aria-label"));
    if (!name || !/\.[A-Za-z0-9]{1,8}$/.test(name) || !label.includes(name) || label.length <= name.length) {
      return "";
    }
    // Besides the name, a card shows only a kind label ("Document") and its
    // actions (marked as not copied), each in an element of its own; loose
    // text or a sentence means this is not a card.
    if ([...node.childNodes].some((child) => child.nodeType === TEXT_NODE && cleanInline(child.textContent || "").length > 0)) {
      return "";
    }
    const rest = node.cloneNode(true);
    for (const skipped of queryAll(rest, "span[title], [data-markdown-copy='exclude'], button")) {
      skipped.remove();
    }
    const other = cleanInline(rest.textContent || "");
    return other.length <= 24 && other.split(/\s+/).filter(Boolean).length <= 2 ? name : "";
  }

  // ChatGPT's component layout (data-d-component, live 2026-12), which some
  // browsers get in place of the classic one: a cited source is a badge that
  // opens a popover, with its favicon, its name and a "+N" count, but without
  // an address anywhere in the page.
  function isChatGptSourceChip(node) {
    return matchesSelector(node, "[data-d-component='popover-trigger']") &&
      Boolean(queryOne(node, "[data-d-component='badge'] [data-d-component='favicon']")) &&
      !queryOne(node, "a[href]");
  }

  // The name with the link to the first source, as for the classic chip. The
  // address comes from the conversation's data (src/site-content.js).
  function renderChatGptSourceChip(node, state) {
    const { name } = citationChipLabel(node);
    const citation = chatGptCitationOf(node, state);
    if (!citation) {
      state.renderStats.citationsUnlinked = (state.renderStats.citationsUnlinked || 0) + 1;
    }
    return citationLink(name, citation ? citation.url : "");
  }

  // The data's citation for a chip, or null when that is not certain. Chips and
  // citations are matched within one message by what a chip shows (name and
  // count): the only address of that name and count, else the one in the same
  // place among them, provided the page shows as many as the data has. More
  // chips than citations means that one of them is unknown, and which one is
  // not certain.
  function chatGptCitationOf(node, state) {
    const all = state.supplements && Array.isArray(state.supplements.chatgptCitations) ? state.supplements.chatgptCitations : [];
    if (all.length === 0) return null;
    const messageId = visualMessageId(node);
    let container = node;
    while (container.parentElement && !(messageId && ownMessageId(container) === messageId)) {
      container = container.parentElement;
    }
    const cache = state.supplementUsage;
    let matched = cache && cache.get(container);
    if (!matched) {
      const key = (name, more) => JSON.stringify([cleanInline(name), more]);
      const chips = groupBy(
        queryAll(container, "[data-d-component='popover-trigger']").filter(isChatGptSourceChip),
        (chip) => {
          const label = citationChipLabel(chip);
          return key(label.name, label.more);
        },
      );
      const citations = groupBy(
        all.filter((citation) => !messageId || citation.messageId === messageId),
        (citation) => key(citation.name, citation.more),
      );
      matched = new Map();
      for (const [label, group] of chips) {
        const known = citations.get(label) || [];
        const same = known.length >= group.length && known.every((citation) => citation.url === known[0].url);
        if (same || known.length === group.length) {
          group.forEach((chip, index) => matched.set(chip, same ? known[0] : known[index]));
        }
      }
      if (cache) cache.set(container, matched);
    }
    return matched.get(node) || null;
  }

  function groupBy(items, keyOf) {
    const groups = new Map();
    for (const item of items) {
      const key = keyOf(item);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    return groups;
  }

  // A checklist row in ChatGPT's component layout: a checkbox button and its
  // label, which would otherwise export as a plain paragraph.
  function isChatGptCheckRow(node) {
    if (!node || node.nodeType !== ELEMENT_NODE) return false;
    const children = directChildren(node);
    return children.some((child) => matchesSelector(child, "[role='checkbox'][data-d-component='checkbox']")) &&
      children.some((child) => child.localName === "label");
  }

  function renderChatGptCheckRow(node, state) {
    const box = directChildren(node).find((child) => matchesSelector(child, "[role='checkbox']"));
    const text = cleanInline(renderChildren(node, state).replace(/\u0002?\n+/g, " "));
    if (!text) return "";
    const item = `${attr(box, "aria-checked") === "true" ? "[x]" : "[ ]"} ${text}`;
    if (state.inTable) return item;
    return `- ${item}\n${isChatGptCheckRow(node.nextElementSibling) ? "" : "\n"}`;
  }

  // A source chip: favicon, source name, and a hidden "+N" count of further
  // sources. Only the name and the link are content.
  function renderCitationChip(node) {
    return citationLink(citationChipLabel(node).name, resolveUrl(node, "href"));
  }

  // The name a source chip shows, and its count of further sources.
  function citationChipLabel(node) {
    const label = node.cloneNode(true);
    let more = 0;
    for (const decoration of queryAll(label, "img, svg, [aria-hidden='true']")) {
      decoration.remove();
    }
    // The "+N" count of further sources is chrome; ChatGPT shows it as plain
    // text at some widths (live 2026-12, "nips.cc+1"). It is its own element;
    // a name that ends in "+digits" itself ("C++20") keeps them.
    for (const count of queryAll(label, "*")) {
      if (count.children.length === 0 && /^\+\d+$/.test(cleanInline(count.textContent || ""))) {
        more = Number(cleanInline(count.textContent || "").slice(1));
        count.remove();
      }
    }
    return { name: cleanInline(label.textContent || ""), more };
  }

  function citationLink(name, href) {
    if (!href || /^javascript:/i.test(href)) {
      return name ? escapeMarkdownText(name, () => false) : "";
    }
    // Marked like every generated link; see finalizeLinkMarks.
    return `${LINK_MARK}[${escapeLinkLabel(name || href)}](${formatLinkDestination(href)})`;
  }

  function renderClaudeArtifact(node) {
    const titleNode = queryOne(node, "[class*='leading-tight']");
    const opener = queryOne(node, "button[aria-label]");
    const title = cleanInline(
      (titleNode && titleNode.textContent) ||
        (opener ? attr(opener, "aria-label").replace(/^(?:View|Open)\s+/i, "") : ""),
    );
    const kindNode = titleNode && titleNode.nextElementSibling;
    const kind = kindNode ? cleanInline(kindNode.textContent || "") : "";
    return `[Artifact: ${escapeLinkLabel(title || "untitled")}${kind ? ` (${escapeLinkLabel(kind)})` : ""}]\n\n`;
  }

  // ---------------------------------------------------------------------------
  // Content shown behind a card: Claude's artifacts and files, ChatGPT's
  // generated files, Gemini's Canvas documents. The page shows only a card
  // (the content opens in a side panel or downloads); the content comes from
  // the site's conversation data (src/site-content.js, read by the content
  // script and passed in as options.supplements) or, for a Gemini document,
  // from the chip itself. Each card is followed by its content as a fenced
  // block of its source (user's choice 2026-12-03: every version in full where
  // its card appears); the HTML export shows it as a section of its own.

  // Claude (2026-12): a card for an artifact (a document or a web page,
  // opened from data-opens-artifact) or for a file the reply made.
  const CLAUDE_CARD_SELECTOR = "[data-testid='file-card-block'], [data-file-row-card]";
  // Text larger than this is left out of the Markdown (named, with its size).
  const MAX_CONTENT_CHARS = 2 * 1024 * 1024;
  // All cards of an export together (the export travels as one message).
  const CONTENT_BUDGET_CHARS = 16 * 1024 * 1024;
  const CONTENT_KIND_LABELS = { document: "document", page: "web page" };

  function renderClaudeCard(node, state) {
    // The open button (the card's Share button opens the artifact too).
    const opener = queryOne(node, "[data-testid='frame-card-open'][data-opens-artifact]") || queryOne(node, "[data-opens-artifact]");
    const fileOpener = queryOne(node, "[data-testid='file-card-open']");
    const button = opener || fileOpener;
    // The name the card shows; the button's label adds a verb in the page's
    // language ("View ..."), so it is only the fallback.
    const label = cleanInline((button && button.textContent) || "") ||
      cleanInline(attr(button, "aria-label").replace(/^(?:View|Open)\s+/i, ""));
    const turnKey = claudeTurnKey(node);
    if (opener) {
      const url = attr(opener, "data-opens-artifact");
      const id = (/\/artifact\/([^/?#]+)/i.exec(url) || [])[1] || url;
      const version = pickClaudeVersion(state, [(entry) => (entry.kind === "page" || entry.kind === "document") && entry.id === id], turnKey, `artifact:${id}`);
      // Without the conversation data, a document card still says it is one.
      const mark = attr(queryOne(node, "[data-artifact-mark]"), "data-artifact-mark");
      const kind = version ? version.kind : mark === "document" ? "document" : "";
      return renderContentBlock(state, {
        label: "Artifact",
        title: label || (version && version.title) || "untitled",
        kind: CONTENT_KIND_LABELS[kind] || "",
        url: /^https:\/\//i.test(url) ? url : "",
        name: version ? (kind === "page" ? `${version.title || label || "page"}.html` : `${version.title || label || "document"}.md`) : "",
        language: version ? version.language : "",
        text: version ? version.text : null,
        runText: version ? version.runText : undefined,
        runnable: kind === "page",
        source: "claude",
      });
    }
    // A file card: its label is the file's name without its extension; the
    // description under it reads "<kind> · <TYPE>". A file matches by both
    // (notes.csv and notes.md are two cards), by its name alone when the type
    // is not its extension.
    const describedBy = attr(fileOpener, "aria-describedby");
    const description = describedBy ? queryAll(node, "[id]").find((element) => element.id === describedBy) : null;
    const typeLine = cleanInline((description && description.textContent) || "");
    const type = (/·\s*([A-Za-z0-9]{1,8})\s*$/.exec(typeLine) || [])[1] || "";
    // A file of another known type is never shown under the card (only
    // notes.md left for a "notes · CSV" card); a name written exactly as the
    // card shows it comes before one that only matches by its letters
    // ("a.b.md" before "ab.md" for "a.b").
    const cardType = canonicalFileType(type);
    const stemOf = (name) => String(name || "").replace(/\.[A-Za-z0-9]{1,8}$/, "").normalize("NFKC").toLowerCase();
    const cardStem = (type && label.toLowerCase().endsWith(`.${type.toLowerCase()}`) ? label.slice(0, -type.length - 1) : label)
      .normalize("NFKC").toLowerCase();
    const named = (entry) => entry.kind === "file" && fileNameMatchesCard(entry.name, label, type);
    const exact = (entry) => named(entry) && stemOf(entry.name) === cardStem;
    const typed = (entry) => named(entry) && canonicalFileType(fileExtension(entry.name)) === cardType;
    const compatible = (entry) => {
      const own = canonicalFileType(fileExtension(entry.name));
      return named(entry) && (!own || own === cardType || !KNOWN_FILE_TYPES.has(own) || !KNOWN_FILE_TYPES.has(cardType));
    };
    const tests = type
      ? [(entry) => exact(entry) && typed(entry), typed, (entry) => exact(entry) && compatible(entry), compatible]
      : [exact, named];
    const version = pickClaudeVersion(state, tests, turnKey, `file:${alnumKey(label)}.${type.toLowerCase()}`);
    const name = version ? version.name : `${label || "file"}${type ? `.${type.toLowerCase()}` : ""}`;
    return renderContentBlock(state, {
      label: "Generated file",
      title: name,
      kind: "",
      url: "",
      name,
      language: version ? version.language : "",
      text: version ? version.text : null,
      runnable: false,
      source: "claude",
    });
  }

  // The prompt's id a Claude reply belongs to (data-turn-key, with the reply's
  // "-hub-reply" suffix taken off), which the conversation data has as the
  // reply's parent.
  function claudeTurnKey(node) {
    for (let current = node; current && current.nodeType === ELEMENT_NODE; current = current.parentElement) {
      const key = attr(current, "data-turn-key");
      if (key) return key.replace(/-hub-reply$/, "");
    }
    return "";
  }

  // The version a card shows: one its reply made (by the reply's prompt id),
  // the reply's cards for the same thing taking its versions in order (a file
  // presented twice); else, when the page gives no id, the next one in
  // conversation order. The first test that matches anything is used.
  function pickClaudeVersion(state, tests, turnKey, usageKey) {
    const supplements = state.supplements;
    const all = supplements && Array.isArray(supplements.claude) ? supplements.claude : [];
    let versions = [];
    for (const matches of tests) {
      versions = all.filter((entry) => matches(entry) && (!turnKey || entry.turnKey === turnKey));
      if (versions.length > 0) break;
    }
    if (versions.length === 0) return null;
    const usage = state.supplementUsage;
    const key = `claude\u0000${turnKey}\u0000${usageKey}`;
    const count = usage ? usage.get(key) || 0 : 0;
    if (usage) usage.set(key, count + 1);
    // Repeated cards of one artifact in a reply show its one version.
    return turnKey ? versions[Math.min(count, versions.length - 1)] : versions[count] || null;
  }

  // Letters and digits, lowercased.
  function alnumKey(value) {
    return String(value || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  }

  // File types a card may name, as their usual extension: a card of one of
  // these never shows a file of another.
  const FILE_TYPE_ALIASES = { markdown: "md", htm: "html", yml: "yaml", jpeg: "jpg", text: "txt", tif: "tiff" };
  const KNOWN_FILE_TYPES = new Set(("md csv tsv txt json html css js mjs cjs ts tsx jsx py ipynb r sql xml yaml toml ini " +
    "svg pdf doc docx xls xlsx ppt pptx odt ods odp rtf tex bib png jpg gif webp bmp tiff ico zip tar gz " +
    "sh bat ps1 java c h cpp hpp cs go rs rb php swift kt lua pl m mat log").split(" "));

  function canonicalFileType(type) {
    const value = String(type || "").toLowerCase();
    return FILE_TYPE_ALIASES[value] || value;
  }

  function fileExtension(name) {
    return ((/\.([A-Za-z0-9]{1,8})$/.exec(String(name || "")) || [])[1] || "").toLowerCase();
  }

  // A file card's label is the file's name without its extension
  // ("app.config" for app.config.json), sometimes with it.
  function fileNameMatchesCard(name, label, type) {
    const key = alnumKey(type && label.toLowerCase().endsWith(`.${type.toLowerCase()}`) ? label.slice(0, -type.length - 1) : label);
    if (!key) return false;
    const stem = String(name || "").replace(/\.[A-Za-z0-9]{1,8}$/, "");
    return alnumKey(stem) === key || alnumKey(name) === key;
  }

  // ChatGPT: a file card in a reply, with the file's content when the export
  // could read it: the file of that name the reply's message linked (a card
  // shown twice shows it twice), never another message's; by name alone only
  // when the page gives no message id.
  function renderChatGptGeneratedFile(node, state, name) {
    const files = state.supplements && Array.isArray(state.supplements.chatgptFiles) ? state.supplements.chatgptFiles : null;
    let file = null;
    if (files) {
      const usage = state.supplementUsage;
      const messageId = visualMessageId(node);
      const used = (entry) => usage && usage.get(entry) === true;
      const named = files.filter((entry) => entry.name === name && (!messageId || entry.messageId === messageId));
      file = named.find((entry) => !used(entry)) || (messageId && named.length > 0 ? named[named.length - 1] : null);
      if (file && usage) usage.set(file, true);
    }
    return renderContentBlock(state, {
      label: "Generated file",
      title: name,
      kind: "",
      url: "",
      name,
      language: file ? file.language || "" : "",
      text: file && typeof file.text === "string" ? file.text : null,
      dataUrl: file && typeof file.dataUrl === "string" ? file.dataUrl : "",
      size: file && Number.isFinite(file.size) ? file.size : 0,
      // Why the content is missing, when the content script says (its
      // size, in bytes, or a download that failed).
      tooLargeBytes: file && Number.isFinite(file.tooLarge) && file.tooLarge > 0 ? file.tooLarge : 0,
      // The size is only a lower bound (the download stopped at the limit).
      tooLargeAtLeast: Boolean(file && file.tooLargeAtLeast),
      // Past the budget for stored files (all files together).
      overBudget: Boolean(file && file.overBudget),
      failed: Boolean(file && file.failed),
      binary: Boolean(file && file.binary),
      runnable: false,
      source: "chatgpt",
    });
  }

  // Whether a page (or a part of it) shows a card whose content needs the
  // site's conversation data: Claude's artifact and file cards, ChatGPT's
  // generated-file cards and map widgets. src/content-script.js asks before
  // reading the data, so a conversation without them waits for no request.
  function hasContentCards(root, siteId) {
    if (!root || typeof root.querySelector !== "function") return false;
    const self = root.nodeType === ELEMENT_NODE ? [root] : [];
    // Not the cards of a conversation the page keeps for going back (see
    // shownTurns); a card merely hidden inside this one is still exported.
    const hiddenBy = hiddenPageTest();
    const find = (selector) => [...self.filter((node) => matchesSelector(node, selector)), ...queryAll(root, selector)]
      .filter((node) => hiddenBy(node) !== "inactive");
    if (siteId === "claude") {
      return find(CLAUDE_CARD_SELECTOR).length > 0;
    }
    if (siteId === "chatgpt") {
      if (find(CHATGPT_MAP_SELECTOR).length > 0) return true;
      if (find("[data-d-component='popover-trigger']").some(isChatGptSourceChip)) return true;
      // A file the user uploaded is shown as a card too; only a reply's are generated.
      return find("button[aria-label]").some((button) => button.parentElement && !inChatGptUserTurn(button) &&
        Boolean(chatGptFileCardName(button.parentElement)));
    }
    return false;
  }

  // Inside a prompt: the older layout's role, or the newer one's user unit.
  function inChatGptUserTurn(node) {
    for (let current = node; current && current.nodeType === ELEMENT_NODE; current = current.parentElement) {
      if (attr(current, "data-message-author-role") === "user" || attr(current, "data-turn") === "user" ||
        /:user$/.test(attr(current, "data-chatgpt-search-unit-key"))) {
        return true;
      }
    }
    return false;
  }

  // Gemini: a Canvas document chip holds the whole document in its editor.
  function isGeminiDocumentChip(node) {
    return matchesSelector(node, GEMINI_CANVAS_SELECTOR) &&
      Boolean(queryOne(node, ".immersive-editor")) &&
      !queryOne(node, "iframe, web-preview, xap-code-editor, .monaco-editor, [value='code']");
  }

  function renderGeminiDocument(node, state) {
    const titleNode = queryOne(node, ".title") || queryOne(node, "[data-test-id*='title']");
    const editor = queryOne(node, ".immersive-editor [contenteditable]") || queryOne(node, ".immersive-editor");
    const text = renderDetachedMarkdown(editor, state);
    return renderContentBlock(state, {
      label: "Canvas",
      title: cleanInline((titleNode && titleNode.textContent) || "") || "untitled",
      kind: "document",
      url: "",
      name: `${cleanInline((titleNode && titleNode.textContent) || "") || "document"}.md`,
      language: "markdown",
      text: text || null,
      runnable: false,
      source: "gemini",
    });
  }

  // A part of the page rendered as a Markdown document of its own: its
  // headings keep their levels and its code is fenced in place.
  function renderDetachedMarkdown(node, state) {
    if (!node) return "";
    const own = {
      ...state,
      codeBlocks: [],
      htmlTokens: null,
      // The HTML export stores the document's images like the reply's.
      detachedImages: state.htmlTokens && Array.isArray(state.htmlTokens.images) ? state.htmlTokens.images : null,
      preserveWhitespace: false,
      userTurn: false,
      inTable: false,
      inThinking: false,
      renderStats: { thinkingBlocks: 0, visuals: 0 },
    };
    const body = cleanMessageMarkdown(renderChildren(node, own));
    const assembled = finalizeLinkMarks(finalizeVisualEdges(finalizeHardBreaks(body))).replace(/\u0005/g, "    ");
    return expandCodePlaceholders(expandInlineCode(assembled, own.codeBlocks), own.codeBlocks).replace(/^(?:[ \t]*\n)+|\s+$/g, "");
  }

  // The card's label line and its content. Markdown: the label (a link when
  // the card has an address), then the content as a fenced block of its
  // source. HTML export: one token the page renders as a section.
  function renderContentBlock(state, block) {
    const stats = state.renderStats;
    const known = typeof block.text === "string";
    // Why there is no content, when the content script says: a file larger
    // than it reads (in bytes), a download that failed.
    const tooLargeBytes = !known && Number.isFinite(block.tooLargeBytes) && block.tooLargeBytes > 0 ? block.tooLargeBytes : 0;
    const failed = !known && !tooLargeBytes && Boolean(block.failed);
    const overBudget = !known && !tooLargeBytes && !failed && Boolean(block.overBudget);
    if (tooLargeBytes) {
      stats.contentTooLarge = (stats.contentTooLarge || 0) + 1;
    } else if (overBudget) {
      stats.contentOmitted = (stats.contentOmitted || 0) + 1;
    } else if (failed) {
      stats.contentFailed = (stats.contentFailed || 0) + 1;
    } else if (!known && !block.dataUrl && !block.binary) {
      stats.contentMissing = (stats.contentMissing || 0) + 1;
      if (block.source) {
        stats.contentMissingBySite = stats.contentMissingBySite || {};
        stats.contentMissingBySite[block.source] = (stats.contentMissingBySite[block.source] || 0) + 1;
      }
    }
    let text = known && block.text.length <= MAX_CONTENT_CHARS ? block.text : null;
    if (known && text === null) {
      stats.contentTooLong = (stats.contentTooLong || 0) + 1;
    }
    // All cards' content together stays within a budget, so that the export
    // still fits in one file (Chrome's message size limit).
    let omitted = overBudget;
    const budget = state.contentBudget;
    if (text !== null && budget) {
      if (text.length > budget.left) {
        text = null;
        omitted = true;
        stats.contentOmitted = (stats.contentOmitted || 0) + 1;
      } else {
        budget.left -= text.length;
      }
    }
    if (state.htmlTokens) {
      const token = htmlToken(state, {
        type: "content",
        label: block.label,
        title: cleanInline(block.title || ""),
        kind: block.kind || "",
        url: block.url || "",
        name: cleanInline(block.name || ""),
        language: block.language || "",
        text,
        tooLarge: known && text === null && !omitted ? block.text.length : 0,
        tooLargeBytes,
        tooLargeAtLeast: Boolean(tooLargeBytes && block.tooLargeAtLeast),
        failed,
        omitted,
        dataUrl: block.dataUrl || "",
        binary: Boolean(block.binary),
        runnable: Boolean(block.runnable && text),
        // The page as it runs when that differs from its text (its modules
        // linked in, src/site-content.js inlinePageAssets).
        runText: block.runnable && text && typeof block.runText === "string" ? block.runText : "",
        // The page's interactive version of a web page artifact, by key.
        key: block.runnable && text ? `content-${state.htmlTokens.items.length}` : "",
      });
      return `\n\n${token}\n\n`;
    }
    const kind = block.kind ? ` (${visualLabelText(block.kind)})` : "";
    const title = `${block.label}: ${visualLabelText(block.title || "untitled")}${kind}`;
    const label = block.url ? `[${title}](${formatLinkDestination(block.url)})` : `[${title}]`;
    if (text === null) {
      const note = omitted
        ? "\n\n(Content not included: the export's limit for the content of artifacts and files was reached.)"
        : known
          ? `\n\n(Content not included: ${formatSize(block.text.length)} of text.)`
          : tooLargeBytes
            ? `\n\n(Content not included: the file is ${block.tooLargeAtLeast ? "more than " : ""}${formatBytes(tooLargeBytes)}, larger than the export reads.)`
            : failed
              ? "\n\n(Content not included: the file could not be downloaded from the site.)"
              : "";
      return `\n\n${label}${note}\n\n`;
    }
    // Windows line ends (a CSV file) would leave a carriage return on each line.
    const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    const fence = createBacktickFence(lines, 3);
    const fenced = `${fence}${block.language || ""}\n${lines}\n${fence}`;
    if (!state.codeBlocks) {
      return `\n\n${label}\n\n${fenced}\n\n`;
    }
    state.codeBlocks.push(fenced);
    return `\n\n${label}\n\n\u0000CODE${state.codeBlocks.length - 1}\u0000\n\n`;
  }

  function formatSize(characters) {
    const units = ["characters", "KB", "MB"];
    if (characters < 1024) return `${characters} ${units[0]}`;
    if (characters < 1024 * 1024) return `${Math.round(characters / 1024)} KB`;
    return `${(characters / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} bytes`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  // ChatGPT's map widget (genui map_widget_v2): a map drawn on a canvas with a
  // marker per place. The places are its content: the markers' names, with
  // their addresses from the conversation data when the export read it.
  const CHATGPT_MAP_SELECTOR = "[data-testid='businesses-map-widget']";

  // A marker is the element with the place's coordinates; its name is its
  // label (or its button's). Other text in the widget (the usage hint "Use two
  // fingers to move the map", in the reader's language) is not a place.
  function describeChatGptMap(node) {
    const names = uniqueStrings(
      queryAll(node, "[data-map-marker-longitude], [data-map-marker-latitude]")
        .map((marker) => {
          const label = queryOne(marker, "[data-map-label-blocker]");
          const button = queryOne(marker, "button[aria-label], [role='button'][aria-label]");
          return cleanInline((label && label.textContent) || attr(button, "aria-label") || attr(marker, "aria-label") || "");
        })
        .filter((text) => text && /[\p{L}\p{N}]/u.test(text) && text.length <= 120),
    );
    return { title: "Map", kind: "map", details: [{ places: names }], block: true };
  }

  // Each map widget takes one map of the data: of its message, the first one
  // not taken yet that has a place the page shows (the next in order when the
  // page drew no names).
  function renderMapPlaces(names, state, node) {
    const maps = state.supplements && Array.isArray(state.supplements.chatgptMaps) ? state.supplements.chatgptMaps : [];
    const messageId = node ? visualMessageId(node) : "";
    const usage = state.supplementUsage;
    const unused = maps.filter((map) => (!messageId || map.messageId === messageId) && !(usage && usage.get(map)));
    const shows = (map) => (map.points || []).some((point) => names.includes(cleanInline(point.name || "")));
    const map = (names.length > 0 ? unused.find(shows) : unused[0]) || null;
    if (map && usage) usage.set(map, true);
    const known = map ? (map.points || []).filter((point) => cleanInline(point.name || "")) : [];
    const lines = [];
    const listed = new Set();
    const add = (line) => {
      if (!lines.includes(line)) lines.push(line);
    };
    const place = (point) => {
      listed.add(point);
      const name = cleanInline(point.name);
      add(point.address ? `${name}: ${cleanInline(point.address)}` : name);
    };
    // A name the page drew: every place of that name (the branches of one
    // business are drawn alike).
    for (const name of names) {
      const points = known.filter((point) => cleanInline(point.name) === name);
      if (points.length === 0) add(name);
      points.forEach(place);
    }
    // The places the data has that the page did not draw (all of them when it
    // drew no markers).
    known.filter((point) => !listed.has(point)).forEach(place);
    return lines.map((line) => `- ${escapeMarkdownText(line, () => true)}`).join("\n");
  }

  // Inline visuals: charts, diagrams and small apps a site draws inside a reply.
  // Markdown cannot hold them, so each becomes a labelled placeholder (counted
  // for an export warning) instead of vanishing or leaking its labels as text.
  // Claude: an MCP App row (the visual's frame, or a tool row when no frame shows).
  const CLAUDE_APP_ROW_SELECTOR = "[data-mcp-app-row]";
  // ChatGPT: the built-in learning modules and charts its replies' genui markers
  // expand to, drawn in the page itself. Only the "learning" component is known
  // to be a module; other components keep their normal rendering.
  const CHATGPT_MODULE_SELECTOR = "[data-conversation-component='learning'], [data-learning-block='true']";
  const CHATGPT_CHART_SELECTOR = "[data-chart-content-reference]";
  // Gemini: a Canvas entry (an app preview in a frame, or a document chip).
  const GEMINI_CANVAS_SELECTOR = "immersive-entry-chip";
  const VISUAL_SKIP = { skip: true };
  const MATH_SOURCE_SELECTOR = ".katex, math, mjx-container, [data-latex], [data-tex], [data-math], [data-math-source]";

  // A placeholder description for a visual, VISUAL_SKIP for a drawing with
  // nothing to say (an icon, a hidden element), or null when the node is not a
  // visual. Site blocks (block: true) stand as paragraphs of their own; a generic
  // drawing is phrasing content and keeps its place inside a sentence or link.
  function describeVisual(node) {
    if (matchesSelector(node, CLAUDE_APP_ROW_SELECTOR)) {
      return describeClaudeAppRow(node);
    }
    if (matchesSelector(node, CHATGPT_MODULE_SELECTOR)) {
      return describeChatGptModule(node);
    }
    if (matchesSelector(node, CHATGPT_CHART_SELECTOR)) {
      return describeChatGptChart(node);
    }
    if (matchesSelector(node, CHATGPT_MAP_SELECTOR)) {
      return describeChatGptMap(node);
    }
    if (matchesSelector(node, GEMINI_CANVAS_SELECTOR)) {
      // A Canvas document is text, exported as such (renderGeminiDocument).
      return isGeminiDocumentChip(node) ? null : describeGeminiCanvas(node);
    }
    switch (node.localName) {
      case "svg":
        return describeInlineSvg(node);
      case "canvas":
        return describeCanvas(node);
      case "iframe":
        return describeFrame(node);
      default:
        return null;
    }
  }

  function describeClaudeAppRow(node) {
    // The frame's title is "<app>: <visual title>"; without a frame, the tool row
    // reads "Used <app>: <tool title>".
    const frame = queryOne(node, "iframe");
    const toolRow = queryOne(node, "[data-testid='tool-cell-row']");
    // The tool row's label is the leaf that reads "Used <app>: <title>"; an avatar
    // initial may come before it and a status badge after it. Without a colon,
    // the longest text leaf is the label.
    const leaves = toolRow
      ? [toolRow, ...queryAll(toolRow, "*")].filter((element) => element.children.length === 0 && cleanInline(element.textContent).length > 0)
      : [];
    const rowLabel = leaves.find((element) => element.textContent.includes(":")) ||
      leaves.reduce((longest, element) => (!longest || cleanInline(element.textContent).length > cleanInline(longest.textContent).length ? element : longest), null);
    const label = cleanInline(
      (frame && attr(frame, "title")) || (rowLabel ? String(rowLabel.textContent || "").replace(/^\s*Used\s+/i, "") : ""),
    );
    const appName = cleanInline((queryOne(node, "[id^='mcp-app-frame-name-']") || {}).textContent || "");
    // With the app's name known, only its own "<app>: " prefix is stripped, so a
    // title that has a colon of its own stays whole.
    const prefix = appName ? `${appName}:` : "";
    const split = appName
      ? (label.startsWith(prefix) ? [label, appName, label.slice(prefix.length).trim()] : null)
      : /^([^:]{1,60}):\s*(.+)$/.exec(label);
    return {
      title: split ? split[2] : label,
      kind: appName || (split ? cleanInline(split[1]) : ""),
      details: [],
      block: true,
    };
  }

  function describeChatGptModule(node) {
    const type = attr(node, "data-conversation-learning-type") || "learning module";
    // The headline formula and the caption lines are the module's text at its
    // current setting; the controls and the drawing are left out.
    // queryAll is in document order, so the first match is the outermost one.
    const formula = queryAll(node, "[role='math'], .katex").find(
      (math) => !closestWithin(math, "[data-learning-block-caption-line], [data-input-selector-group], .control-panel", node),
    );
    const captions = queryAll(node, "[data-learning-block-caption-line]");
    return {
      title: humanizeIdentifier(type),
      kind: "interactive module",
      details: [...(formula ? [{ node: formula, math: true }] : []), ...captions.map((caption) => ({ node: caption }))],
      block: true,
    };
  }

  function describeChatGptChart(node) {
    const section = queryOne(node, "section") || node;
    // The header holds the title and the subtitle; a first child that holds the
    // plot itself (no header) must not lend its axis labels as a title.
    const header = section.firstElementChild;
    const isHeader = header && !matchesSelector(header, "[role='img']") && !queryOne(header, "[role='img'], svg, canvas, ul, button");
    const heading = isHeader ? directChildren(header).find((child) => child.localName !== "p") : null;
    const figure = queryOne(node, "[role='img'][aria-label]");
    // The section names its title element (aria-labelledby); the header and the
    // figure's label are fallbacks.
    const title = cleanInline(
      labelledByText(section) || (heading && heading.textContent) || (figure ? attr(figure, "aria-label").replace(/\s+chart$/i, "") : ""),
    );
    // Subtitle and footnote; the axis ticks, legend and the screen-reader list of
    // data points stay out.
    const notes = queryAll(section, "p").filter(
      (paragraph) => !closestWithin(paragraph, "[role='img'], .sr-only, [data-block-actions]", section),
    );
    return { title, kind: "chart", details: notes.map((paragraph) => ({ node: paragraph })), block: true };
  }

  function describeGeminiCanvas(node) {
    const frame = queryOne(node, "iframe");
    const titleNode = queryOne(node, ".title") || queryOne(node, "[data-test-id*='title']");
    // An app shows a preview frame, or its code editor while the Code tab is open.
    const isApp = frame || queryOne(node, "web-preview, xap-code-editor, [value='code']");
    return {
      title: cleanInline((titleNode && titleNode.textContent) || (frame && attr(frame, "title")) || ""),
      kind: isApp ? "Canvas app" : "Canvas",
      details: [],
      block: true,
    };
  }

  function describeInlineSvg(node) {
    // MathJax's SVG output is an equation, not a drawing: leave it to the math
    // path (and, without a TeX source, to its readable title).
    if (closestWithin(node, "[class*='MathJax'], [class*='mathjax']", null)) {
      return null;
    }
    if (attr(node, "aria-hidden") === "true" || isHiddenElement(node)) {
      return VISUAL_SKIP;
    }
    // An explicitly small drawing is an icon, even one with a letter in it (an
    // avatar's initials, a file-type badge).
    const width = parseFloat(attr(node, "width"));
    const height = parseFloat(attr(node, "height"));
    if (width < 48 || height < 32) {
      return VISUAL_SKIP;
    }
    const name = labelledByText(node) || cleanInline(attr(node, "aria-label") || svgTitle(node));
    // A drawing with text of its own (labels, axes) is a chart or a diagram; so is
    // a named image with enough shapes or a large drawing area. Anything else is
    // an icon, whose <title> must not leak into the prose.
    const drawsText = queryAll(node, "text, foreignObject").some(
      (element) => cleanInline(element.textContent).length > 0 && !closestWithin(element, "defs, symbol, clipPath, mask", node),
    );
    const shapes = queryAll(node, "path, rect, circle, ellipse, line, polyline, polygon").length;
    const large = width >= 100 && height >= 60;
    if (!drawsText && !(name && attr(node, "role") === "img" && (shapes >= 5 || large))) {
      return VISUAL_SKIP;
    }
    return { title: name || "drawing", kind: "", details: [] };
  }

  function svgTitle(node) {
    const titleNode = directChildren(node).find((child) => child.localName === "title");
    return titleNode ? titleNode.textContent || "" : "";
  }

  // The text of the elements an aria-labelledby names, looked up in the node's
  // own tree first (a detached snapshot), then in the page.
  function labelledByText(node) {
    const ids = attr(node, "aria-labelledby").trim().split(/\s+/).filter(Boolean);
    const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    return cleanInline(
      ids
        .map((id) => {
          const selector = `[id="${id.replace(/["\\]/g, "\\$&")}"]`;
          const target = (root && root !== node && typeof root.querySelector === "function" && root.querySelector(selector)) ||
            (typeof node.querySelector === "function" && node.querySelector(selector)) ||
            (node.ownerDocument && node.ownerDocument.getElementById(id));
          return target ? cleanInline(target.textContent || "") : "";
        })
        .filter(Boolean)
        .join(" "),
    );
  }

  function describeCanvas(node) {
    // Small canvases are animated icons and avatars, not content. An inline CSS
    // size is what is displayed, whatever the backing store's size.
    const size = (name) => {
      const parsed = parseFloat(attr(node, name));
      const declared = Number.isFinite(parsed) ? parsed : name === "width" ? 300 : 150;
      // A pixel length, or a unitless 0 (not % or em).
      const css = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([\\d.]+)(?:px)?\\s*(?:;|$)`, "i").exec(attr(node, "style"));
      return css ? Math.min(declared, Number(css[1])) : declared;
    };
    if (attr(node, "aria-hidden") === "true" || isHiddenElement(node) || size("width") < 100 || size("height") < 100) {
      return VISUAL_SKIP;
    }
    // Fallback content is the author's own text alternative (a caption, a link
    // to the data): keep it after the placeholder.
    const hasFallback = cleanInline(node.textContent || "").length > 0 || queryOne(node, "img, a[href]");
    const details = hasFallback ? [{ node, children: true }] : [];
    return { title: cleanInline(attr(node, "aria-label") || attr(node, "title")) || "canvas drawing", kind: "", details };
  }

  function describeFrame(node) {
    // 0x0 and 1x1 frames (by attribute or inline style) are trackers and loaders.
    const tiny = (name) => {
      // A pixel length, or a unitless 0 (not % or em).
      const css = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([\\d.]+)(?:px)?\\s*(?:;|$)`, "i").exec(attr(node, "style"));
      return parseFloat(attr(node, name)) <= 2 || (css !== null && Number(css[1]) <= 2);
    };
    if (attr(node, "aria-hidden") === "true" || isHiddenElement(node) || tiny("width") || tiny("height")) {
      return VISUAL_SKIP;
    }
    return { title: cleanInline(attr(node, "title")) || "embedded content", kind: "embedded page", details: [] };
  }

  // Hidden by an attribute or an inline style on the element or an ancestor (up
  // to the page, or to the root of a detached snapshot).
  function isHiddenElement(node) {
    for (let current = node; current && current.nodeType === ELEMENT_NODE; current = current.parentElement) {
      if (current.hasAttribute("hidden") || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attr(current, "style"))) {
        return true;
      }
    }
    return false;
  }

  function visualMessageId(node) {
    for (let current = node; current && current.nodeType === ELEMENT_NODE; current = current.parentElement) {
      const id = ownMessageId(current);
      if (id) {
        return id;
      }
    }
    return "";
  }

  function ownMessageId(node) {
    return attr(node, "data-chatgpt-selection-message-id") || attr(node, "data-message-id");
  }

  function renderVisual(visual, state, node) {
    state.renderStats.visuals = (state.renderStats.visuals || 0) + 1;
    const label = state.htmlTokens
      ? htmlToken(state, {
        type: "visual",
        // Normalized as visualIdentity does, which the picture is checked against.
        title: cleanInline(String(visual.title || "untitled").replace(/\p{Co}/gu, "").replace(/\s+/g, " ")) || "untitled",
        kind: cleanInline(String(visual.kind || "").replace(/\p{Co}/gu, "").replace(/\s+/g, " ")),
        block: Boolean(visual.block),
        // The picture the export took of it, if any (see VISUAL_KEY_ATTRIBUTE).
        key: node ? attr(node, VISUAL_KEY_ATTRIBUTE) : "",
        // The site's id of the message showing it (ChatGPT), so that its
        // interactive version comes from that very message (src/visual-replay.js).
        messageId: node ? visualMessageId(node) : "",
      })
      : `[Visual: ${visualLabelText(visual.title || "untitled")}${visual.kind ? ` (${visualLabelText(visual.kind)})` : ""}]`;
    const details = visual.details
      .map((detail) => {
        if (detail.math) {
          return renderVisualFormula(detail.node, state);
        }
        if (detail.places) {
          return renderMapPlaces(detail.places, state, node);
        }
        const markdown = detail.children ? renderChildren(detail.node, state) : nodeToMarkdown(detail.node, state);
        return cleanMessageMarkdown(markdown).trim();
      })
      .filter(Boolean);
    if (!visual.block) {
      // Phrasing content: the label stays inside its sentence, link or emphasis.
      // Its edges are marked so finalizeVisualEdges can keep two adjacent
      // drawings apart ("[...] [...]", not a "[...][...]" reference link). The
      // HTML export's token needs no edges (its box is set apart by its style),
      // and the spaces they add would split emphasis around it.
      const inline = state.htmlTokens ? label : `${VISUAL_EDGE}${label}${VISUAL_EDGE}`;
      return details.length > 0 ? `${inline}\n\n${details.join("\n\n")}\n\n` : inline;
    }
    return `\n${[label, ...details].join("\n\n")}\n\n`;
  }

  // One line of literal text: a title must not open emphasis, HTML, a link or a
  // heading of its own. Icon-font glyphs (private-use characters) are dropped.
  function visualLabelText(value) {
    const text = cleanInline(String(value || "").replace(/\p{Co}/gu, "").replace(/\s+/g, " "));
    return escapeLinkLabel(escapeMarkdownText(text, () => false));
  }

  // A module's headline formula: its TeX source, else the TeX in its accessible
  // name, else (with the usual notice) its flattened text.
  function renderVisualFormula(node, state) {
    const target = isMathCandidate(node) ? node : queryOne(node, MATH_SOURCE_SELECTOR) || node;
    const notices = [];
    const math = readMath(target, { ...state, warnings: notices });
    const tex = (math && math.tex) || normalizeTex(attr(node, "aria-label"));
    if (tex) {
      // Display math cannot sit in a table cell.
      return formatMath(tex, !state.inTable, state).trim();
    }
    if (math && math.fallbackText) {
      state.warnings.push(...notices);
      return escapeMarkdownText(normalizeText(math.fallbackText), () => false);
    }
    return "";
  }

  // "CIRCLE_AREA" -> "Circle area".
  function humanizeIdentifier(value) {
    const words = cleanInline(String(value || "").replace(/[_-]+/g, " ")).toLowerCase();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
  }

  // Whitespace-only text between blocks (or at the edges of a block) is
  // insignificant in HTML layout; between inline siblings it is a real space.
  function isBlockElement(node) {
    return Boolean(node && node.nodeType === ELEMENT_NODE && BLOCK_TAGS.has(node.localName) && !matchesSelector(node, INLINE_DIV_SELECTOR));
  }

  function isInterBlockWhitespace(textNode) {
    if (/\S/.test(textNode.nodeValue || "")) {
      return false;
    }
    const isBlockSibling = (sibling) => isBlockElement(sibling);
    const previous = adjacentContentSibling(textNode, "previousSibling");
    const next = adjacentContentSibling(textNode, "nextSibling");
    if (isBlockSibling(previous) || isBlockSibling(next)) {
      return true;
    }
    const parent = textNode.parentNode;
    const parentIsBlock = isBlockElement(parent);
    return Boolean(parentIsBlock && (!previous || !next));
  }

  function adjacentContentSibling(node, direction) {
    let sibling = node[direction];
    while (sibling && sibling.nodeType !== ELEMENT_NODE && sibling.nodeType !== TEXT_NODE) {
      sibling = sibling[direction];
    }
    return sibling;
  }

  // True when nothing but whitespace, comments, or a <br> precedes this text node
  // within its block, i.e. its first character starts a Markdown line.
  function isAtLineStart(node) {
    let current = node;
    while (current) {
      let sibling = current.previousSibling;
      while (sibling) {
        if (sibling.nodeType === ELEMENT_NODE) {
          if (sibling.localName === "br" || isBlockElement(sibling)) {
            return true;
          }
          // A drawing that renders nothing (an icon, whose <title> is text) does
          // not move the line on.
          const rendersNothing = /^(?:svg|canvas|iframe)$/.test(sibling.localName) && describeVisual(sibling) === VISUAL_SKIP;
          if (!rendersNothing && /\S/.test(sibling.textContent || "")) {
            return false;
          }
        } else if (sibling.nodeType === TEXT_NODE && /\S/.test(sibling.nodeValue || "")) {
          return false;
        }
        sibling = sibling.previousSibling;
      }
      const parent = current.parentNode;
      if (!parent || parent.nodeType !== ELEMENT_NODE) {
        return true;
      }
      // Heading and table-cell text is always inline content of its own line
      // construct, so list/heading markers there are literal already.
      if (/^(?:h[1-6]|td|th)$/.test(parent.localName)) {
        return false;
      }
      if (isBlockElement(parent)) {
        return true;
      }
      current = parent;
    }
    return true;
  }

  // Escape prose so literal characters in the page's rendered text do not turn
  // into Markdown syntax or raw HTML. Kept deliberately minimal for readability:
  // only characters that can start or delimit a construct are escaped.
  function escapeMarkdownText(text, atLineStart) {
    if (!text) {
      return "";
    }
    let out = String(text)
      // A backslash only escapes ASCII punctuation, so leave "C:\temp" readable;
      // at the end of a text node it could combine with whatever is emitted next
      // (a hard break, an emphasis marker), so escape it there too.
      .replace(/\\(?=[!-/:-@[-`{-~]|$)/g, "\\\\")
      .replace(/[`*$]/g, "\\$&")
      .replace(/<(?=[A-Za-z/!?])/g, "\\<")
      .replace(/&(?=#?[A-Za-z0-9]+;)/g, "\\&")
      // [label](... / [label][ref] / [ref]: would form links.
      .replace(/\[(?=[^\]]*\][([:])/g, "\\[");
    // Intraword underscores (snake_case) never form emphasis.
    out = out.replace(/_/g, (match, index, source) =>
      /[A-Za-z0-9]/.test(source[index - 1] || "") && /[A-Za-z0-9]/.test(source[index + 1] || "") ? "_" : "\\_",
    );
    // Tildes only matter in pairs (GFM strikethrough).
    if ((out.match(/~/g) || []).length >= 2) {
      out = out.replace(/~/g, "\\~");
    }
    const lineStartPattern = /^(\s*)(?:#{1,6}(?=\s|$)|[-+](?=\s)|\d{1,9}[.)](?=\s)|>|=+\s*$|-{2,}\s*$|_{3,}\s*$)/;
    if (lineStartPattern.test(out) && atLineStart()) {
      out = out.replace(/^(\s*)(\d{1,9})([.)])/, "$1$2\\$3").replace(/^(\s*)([#+>=-])/, "$1\\$2");
    }
    return out;
  }

  function isWhitespacePreserving(node) {
    const className = String(node.className || "");
    if (/(?:^|\s)!?(?:[^\s:]+:)*!?whitespace-(?:pre|pre-wrap|pre-line|break-spaces)!?(?=\s|$)/.test(className)) {
      return true;
    }
    const style = attr(node, "style");
    return /white-space\s*:\s*(?:pre|pre-wrap|pre-line|break-spaces)\b/i.test(style);
  }

  function isThinkingNode(node) {
    return THINKING_REMOVABLE_SELECTORS.some((selector) => matchesSelector(node, selector));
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

    // KaTeX pads its HTML with zero-width struts; drop invisible format characters.
    // KaTeX draws \not as a private-use slash glyph laid over the next symbol;
    // without its font that reads as junk followed by "=" (live 2026-12, Kimi).
    const fallbackText = cleanInline(
      String(node.textContent || "")
        .replace(/\p{Cf}/gu, "")
        .replace(/\uE020=/g, "\u2260")
        .replace(/\uE020(\S)/gu, "$1\u0338")
        .replace(PRIVATE_USE_RE, ""),
    );
    if (fallbackText) {
      state.warnings.push(`${SOURCE_LESS_MATH_WARNING}: "${truncate(fallbackText, 80)}"`);
    }
    return { fallbackText, display };
  }

  // Class names that can mark math. Tailwind variant tokens such as
  // "[&_.katex]:text-[1em]" mention a math class without being one (ChatGPT puts
  // them on learning-module captions), so they are left out.
  function mathClassName(node) {
    return String(node.className || "")
      .toLowerCase()
      .split(/\s+/)
      .filter((token) => !/[[\]:&]/.test(token))
      .join(" ");
  }

  function isMathCandidate(node) {
    const tag = node.localName || "";
    const type = attr(node, "type").toLowerCase();
    const className = mathClassName(node);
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
    // data-math-display: ChatGPT's wrapper around the KaTeX of each equation.
    const displayAttr = firstNonEmpty(attr(node, "data-display"), attr(node, "data-math-display")).toLowerCase();
    const className = mathClassName(node);
    if (displayAttr === "true" || type.includes("mode=display")) {
      return true;
    }
    // math-block: Gemini's element for a display equation (math-inline for inline).
    if (/\b(katex-display|math-display|display-math|math-block)\b/.test(className)) {
      return true;
    }
    const closest = typeof node.closest === "function" ? node.closest(".katex-display, .math-display, .display-math, .math-block") : null;
    return Boolean(closest);
  }

  function formatMath(tex, display, state) {
    if (state && state.htmlTokens) {
      const token = htmlToken(state, { type: "math", tex: String(tex), display: Boolean(display) });
      return display ? `\n${token}\n\n` : token;
    }
    if (display) {
      return `\n$$\n${protectDisplayTex(tex)}\n$$\n\n`;
    }
    return `$${tex}$`;
  }

  // HTML export (extractConversation with target "html"): the message Markdown
  // is an intermediate that src/html-export.js renders. What Markdown cannot
  // carry (MathML, a visual's box, an image in verbatim prompt text, a line
  // break in a table cell, the Thinking label) is a token there: one run of
  // letters and digits, which no Markdown parser splits or escapes, carrying a
  // per-export nonce so page text cannot imitate it. Numbered tokens index
  // htmlTokens.items; "b" is a table-cell line break, "h" the Thinking label.
  function createHtmlTokens(nonce) {
    let value = String(nonce || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!value) {
      const random = new Uint8Array(6);
      if (typeof crypto !== "undefined" && crypto && typeof crypto.getRandomValues === "function") {
        crypto.getRandomValues(random);
      } else {
        for (let index = 0; index < random.length; index += 1) random[index] = Math.floor(Math.random() * 256);
      }
      value = Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    return { prefix: `cmx${value}t`, items: [], images: [] };
  }

  function htmlToken(state, item) {
    const tokens = state.htmlTokens;
    tokens.items.push(item);
    return `${tokens.prefix}${tokens.items.length - 1}x`;
  }

  function tableLineBreak(state) {
    return state.htmlTokens ? `${state.htmlTokens.prefix}bx` : "<br>";
  }

  // Opening and closing tokens of an inline element ("so"/"sc" for strong...);
  // src/html-export.js maps them back to tags. Emitted in pairs only.
  const HTML_TAG_TOKEN_LETTERS = { strong: "s", em: "e", del: "d", sup: "p", sub: "q" };

  function htmlTagTokens(state, tag) {
    const letter = HTML_TAG_TOKEN_LETTERS[tag];
    const prefix = state.htmlTokens.prefix;
    return [`${prefix}${letter}ox`, `${prefix}${letter}cx`];
  }

  // A line of display TeX that would open a Markdown block in a reader that does
  // not take $$ blocks first (Pandoc's GFM reader, for one): a setext underline
  // ("="), a list item ("- x", "1. x"), a quote ("> 0"), an ATX heading or a
  // thematic break.
  const MARKDOWN_BLOCK_START_RE = /^ {0,3}(?:=+[ \t]*$|-+[ \t]*$|[-+*](?:[ \t]|$)|>|#{1,6}(?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$)/;
  // Such a line gets four more spaces of indentation: a line indented that far
  // continues the paragraph and opens no block, and TeX ignores the spaces. No
  // character of the source changes, so comments, \verb and \text{} content
  // are safe, and the first line is covered too. The spaces stand in as a
  // sentinel until the message is assembled: paragraph cleanup strips leading
  // spaces, and a display can sit inside a paragraph.
  const TEX_INDENT = "\u0005";

  function protectDisplayTex(tex) {
    return String(tex)
      .split(/\r\n?|\n/)
      .map((line) => (MARKDOWN_BLOCK_START_RE.test(line) ? `${TEX_INDENT}${line}` : line))
      .join("\n");
  }

  function renderHeading(node, state, level) {
    // An ATX heading is a single line.
    // ChatGPT's component layout draws every title in a <strong> of its own;
    // the reply's text has no bold there.
    const content = Array.from(node.childNodes || []).filter((child) =>
      child.nodeType === ELEMENT_NODE || (child.nodeType === TEXT_NODE && cleanInline(child.nodeValue || "")));
    const styled = attr(node, "data-d-component") === "title" && content.length === 1 && content[0].localName === "strong";
    const text = cleanInline(renderChildren(styled ? content[0] : node, state).replace(/\u0002?\n+/g, " "));
    return text ? `${"#".repeat(level)} ${text}\n\n` : "";
  }

  function renderCodeBlock(node, state) {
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
    if (state && state.inTable) {
      // A fenced block cannot live inside a table row.
      return renderInlineCode(source.replace(/\s*\n\s*/g, " "), state);
    }
    // A code block in a prompt shown verbatim (HTML export) is shown as code.
    if (state && state.htmlTokens && state.preserveWhitespace) {
      return `\n${htmlToken(state, { type: "codeblock", text: source, language })}\n`;
    }
    const fence = createBacktickFence(source, 3);
    const fenced = `${fence}${language}\n${source}\n${fence}`;
    if (!state || !state.codeBlocks) {
      return `\n${fenced}\n\n`;
    }
    state.codeBlocks.push(fenced);
    return `\n\n\u0000CODE${state.codeBlocks.length - 1}\u0000\n\n`;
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
    // Gemini instead labels blocks via a .code-block-decoration header, ChatGPT
    // via a [data-markdown-copy='exclude'] header and DeepSeek via a
    // .md-code-block-banner; all also contain controls whose localized text is
    // not part of the language label.
    const containers = collectCodeBlockAncestors(blockNode);
    for (const container of containers) {
      const header = queryOne(container, "[class*='sticky'], [class*='code-block-decoration'], [data-markdown-copy='exclude'], .md-code-block-banner");
      if (!header) continue;
      const label = header.cloneNode(true);
      for (const control of queryAll(label, "button, [role='button'], a, [role='link'], input, select, textarea, summary, [role='menuitem'], [role='checkbox'], [role='switch']")) {
        control.remove();
      }
      const raw = String(label.textContent || "")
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

  // A code block's header label rendered as a plain sibling right before the
  // block (e.g. <div>bash</div><pre>…). The fence already carries the language,
  // so drop the label, but only when it names exactly that language.
  function isRedundantLanguageLabel(node) {
    // Prose elements are never toolbar labels ("<p>Python 3.12 required</p>").
    if ((node.children && node.children.length > 0) || /^(?:p|h[1-6]|li|td|th|blockquote)$/.test(node.localName)) {
      return false;
    }
    const text = cleanInline(node.textContent || "").toLowerCase();
    const next = node.nextElementSibling;
    if (!text || text.length > 24 || !next) {
      return false;
    }
    const pre = next.localName === "pre" ? next : queryOne(next, "pre");
    if (!pre || (pre !== next && !isFirstContentDescendant(next, pre))) {
      return false;
    }
    const code = queryOne(pre, "code") || pre;
    const language = firstNonEmpty(languageFromClass(code), languageFromClass(pre), normalizeLanguageLabel(attr(code, "data-language")));
    // The whole label must be the language, not merely start with it.
    return Boolean(language) && text === language;
  }

  // True when nothing with text precedes `target` inside `root`.
  function isFirstContentDescendant(root, target) {
    const text = String(root.textContent || "");
    const targetText = String(target.textContent || "");
    const index = text.indexOf(targetText);
    return index >= 0 && text.slice(0, index).trim().length === 0;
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

  function renderInlineCode(source, state = {}) {
    if (state.htmlTokens) {
      return htmlToken(state, { type: "code", text: String(source || "") });
    }
    // A code span reads its line endings as spaces anyway; on one line it can
    // never open a fence or split a heading or list item. A table row keeps
    // its own <br> treatment below.
    const value = state.inTable ? String(source || "") : String(source || "").replace(/\r\n?|\n/g, " ");
    const fence = createBacktickFence(value, 1);
    const needsPadding =
      value.startsWith("`") ||
      value.endsWith("`") ||
      (value.startsWith(" ") && value.endsWith(" ") && value.trim().length > 0);
    const padding = needsPadding ? " " : "";
    const markdown = `${fence}${padding}${value}${padding}${fence}`;
    if (!state.codeBlocks) {
      return markdown;
    }
    // Opaque until the message is assembled (expandInlineCode), so prose
    // cleanup cannot fold runs of spaces inside it ("a  b"). In a table row it
    // first gets the cell's own treatment: line breaks and escaped pipes.
    state.codeBlocks.push(state.inTable ? escapeTableCell(markdown.replace(/[ \t]*\n+[ \t]*/g, "<br>")) : markdown);
    return `\u0000INL${state.codeBlocks.length - 1}\u0000`;
  }

  function expandInlineCode(markdown, codeBlocks) {
    return String(markdown || "").replace(/\u0000INL(\d+)\u0000/g, (_match, index) => {
      const code = codeBlocks && codeBlocks[Number(index)];
      return code == null ? "" : code;
    });
  }

  function createBacktickFence(value, minimumLength) {
    const runs = String(value || "").match(/`+/g) || [];
    const longestRun = runs.reduce((longest, run) => Math.max(longest, run.length), 0);
    return "`".repeat(Math.max(minimumLength, longestRun + 1));
  }

  function renderList(node, state, ordered) {
    const items = directChildren(node).filter((child) => child.localName === "li");
    // Lists split by an interleaved code block continue numbering via start=.
    const start = ordered ? Number.parseInt(attr(node, "start"), 10) : NaN;
    const first = Number.isFinite(start) && start >= 0 ? start : 1;
    const lines = items.map((item, index) => {
      const marker = ordered ? `${first + index}.` : "-";
      // Continuation lines must reach the item's content column ("1. " is 3
      // wide, "10. " is 4), or nested blocks escape the item.
      const content = cleanListItem(renderChildren(item, state), marker.length + 1).replace(/^\[([ x])\]\s+/, "[$1] ");
      return `${marker} ${content}`;
    });
    return `${lines.join("\n")}\n\n`;
  }

  function cleanListItem(markdown, indentWidth) {
    const indent = " ".repeat(indentWidth);
    return cleanMessageMarkdown(markdown)
      .split("\n")
      .map((line, index) => (index === 0 || line.length === 0 ? line : `${indent}${line}`))
      .join("\n")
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
    const href = resolveUrl(node, "href");
    const rendered = cleanInline(renderChildren(node, state));
    if (!href || /^javascript:/i.test(href)) {
      return rendered;
    }
    // A prompt is verbatim text in the HTML export: a link the site made there
    // keeps its own text and its full address. A link around an attached image
    // (and nothing else) is the image.
    if (state && state.htmlTokens && state.preserveWhitespace) {
      const text = cleanInline(node.textContent || "");
      if (!text && rendered) {
        return rendered;
      }
      // A thumbnail with a caption: the image, then the caption as the link.
      const images = queryAll(node, "img").map((image) => renderImage(image, state)).join("");
      return `${images}${htmlToken(state, { type: "link", href, text: text || href })}`;
    }
    // A URL the user typed into a prompt, which the site linkified: their text
    // was the bare URL, so keep it rather than add link syntax around it.
    const bare = (value) => String(value || "").replace(/\/+$/, "");
    if (state && state.preserveWhitespace && rendered && bare(rendered) === bare(href)) {
      return rendered;
    }
    // An icon-only link keeps its accessible name (the icon itself renders nothing).
    // Kimi's citation tag is an empty link whose label (the site's name) is drawn
    // from data-site-name (live 2026-12).
    const accessible = rendered ? "" : cleanInline(attr(node, "aria-label") || attr(node, "title") || attr(node, "data-site-name"));
    // An image inside a link is already valid Markdown; escaping its brackets
    // would break it.
    const label = !rendered
      ? escapeLinkLabel(accessible ? escapeMarkdownText(accessible, () => false) : href)
      : /^!\[/.test(rendered)
        ? rendered
        : escapeLinkLabel(rendered);
    // Marked so finalizeLinkMarks can escape a "!" that ends the text before it
    // ("great!" then a citation), which would otherwise turn the link into an image.
    return `${LINK_MARK}[${label}](${formatLinkDestination(href)})`;
  }

  // An unescaped "!" right before a generated link becomes "\!"; the marks go.
  function finalizeLinkMarks(markdown) {
    return String(markdown || "")
      .replace(/(\\*)!\u0007/g, (match, slashes) => (slashes.length % 2 === 1 ? `${slashes}!` : `${slashes}\\!`))
      .replace(/\u0007/g, "");
  }

  function renderImage(node, state = {}) {
    const src = resolveUrl(node, "src") || resolveUrl(node, "data-src");
    const alt = cleanInline(attr(node, "alt"));
    const title = cleanInline(attr(node, "title"));
    // The HTML export stores each image in the file when it can read it
    // (src/content-script.js); it collects their addresses here.
    // A document rendered on its own (a Canvas document) collects them for
    // the export it is part of (detachedImages).
    const images = state.htmlTokens && Array.isArray(state.htmlTokens.images) ? state.htmlTokens.images
      : Array.isArray(state.detachedImages) ? state.detachedImages : null;
    if (src && images && !images.includes(src)) {
      images.push(src);
    }
    // blob: URLs die with the page session, so a link to one is useless in an
    // export; keep the alt text as a placeholder instead. The HTML export shows
    // the image when it stored it, else the same placeholder.
    if (src && /^blob:/i.test(src) && state.htmlTokens) {
      return htmlToken(state, { type: "image", src, alt, title, placeholder: alt ? `[image: ${alt}]` : "[image]" });
    }
    // In a document of the HTML export, the export shows the copy it stored
    // (by this address) or the description.
    if (src && /^blob:/i.test(src) && Array.isArray(state.detachedImages)) {
      return `![${escapeLinkLabel(alt || "image")}](${formatLinkDestination(src)})`;
    }
    if (!src || /^blob:/i.test(src)) {
      return alt ? `[image: ${escapeLinkLabel(alt)}]` : src ? "[image]" : "";
    }
    // A prompt is verbatim text in the HTML export, where Markdown image syntax
    // would stay literal.
    if (state.htmlTokens && state.preserveWhitespace) {
      return htmlToken(state, { type: "image", src, alt, title });
    }
    const safeAlt = escapeLinkLabel(alt || "image");
    const destination = formatLinkDestination(src);
    if (title) {
      // A backslash that would escape what follows it (the closing quote, other
      // punctuation) is doubled; one before a letter ("C:\lab") stays as it is.
      return `![${safeAlt}](${destination} "${title.replace(/\\(?=[!-/:-@[-`{-~]|$)/g, "\\\\").replace(/"/g, '\\"')}")`;
    }
    return `![${safeAlt}](${destination})`;
  }

  // Absolute URL for a link-ish attribute. Relative references (site-internal
  // links, same-origin images) would not resolve once the Markdown leaves the page.
  function resolveUrl(node, name) {
    const raw = attr(node, name).trim();
    if (!raw || /^(?:[a-z][a-z0-9+.-]*:|#)/i.test(raw)) {
      return raw;
    }
    const base = (node.ownerDocument && node.ownerDocument.baseURI) || "";
    try {
      return new URL(raw, base).href;
    } catch (_error) {
      return raw;
    }
  }

  // Link destinations with spaces or unbalanced parentheses need <...> form.
  function formatLinkDestination(url) {
    const value = String(url || "");
    let depth = 0;
    let balanced = true;
    for (const character of value) {
      if (character === "(") depth += 1;
      if (character === ")") depth -= 1;
      if (depth < 0) balanced = false;
    }
    if (/[\s<>]/.test(value) || !balanced || depth !== 0) {
      return `<${value.replace(/[<>]/g, (c) => encodeURIComponent(c)).replace(/ /g, "%20")}>`;
    }
    return value;
  }

  function renderFigure(node, state) {
    const inner = renderChildren(node, state).trim();
    return inner ? `${inner}\n\n` : "";
  }

  // Files uploaded with a Kimi prompt (live 2026-12). An image's src is a signed,
  // expiring link to the user's file, so it is not exported; the placeholder
  // keeps the file name the link carries. Other files keep their visible name.
  function renderKimiAttachments(node) {
    const imageLine = (image) => {
      let name = cleanInline(attr(image, "alt"));
      try {
        name = name || cleanInline(new URL(attr(image, "src"), "https://www.kimi.com/").searchParams.get("filename") || "");
      } catch (_error) {
        // not a URL: keep the bare placeholder
      }
      return name ? `[image: ${escapeLinkLabel(name)}]` : "[image]";
    };
    const lines = [];
    // Each card in page order: image thumbnails, and file cards that show the
    // name and the type separately ("notes" + "TXT"; the icon is not an image).
    for (const item of queryAll(node, ".image-thumbnail, .file-card-container")) {
      if (matchesSelector(item, ".file-card-container")) {
        const nameNode = queryOne(item, ".file-card-info-name");
        const typeNode = queryOne(item, ".file-ext");
        const name = fileNameWithType(nameNode ? nameNode.textContent : "", typeNode ? typeNode.textContent : "");
        lines.push(`[Attachment: ${escapeLinkLabel(name || "file")}]`);
      } else {
        const image = queryOne(item, "img");
        if (image) lines.push(imageLine(image));
      }
    }
    if (lines.length === 0) {
      lines.push(...queryAll(node, "img").map(imageLine));
    }
    if (lines.length === 0) {
      const name = cleanInline(node.textContent || "");
      lines.push(`[Attachment: ${escapeLinkLabel(name || "file")}]`);
    }
    return `${lines.join("\n\n")}\n\n`;
  }

  // A visible file name and its separately shown type ("notes" + "PDF"), unless
  // the name already ends in that same extension ("results.v2" + "PDF" is
  // results.v2.pdf; "notes.pdf" + "PDF" stays notes.pdf).
  function fileNameWithType(name, type) {
    const base = cleanInline(name || "");
    const ext = cleanInline(type || "").toLowerCase();
    if (base && /^[a-z0-9]{1,8}$/.test(ext) && !base.toLowerCase().endsWith(`.${ext}`)) {
      return `${base}.${ext}`;
    }
    return base;
  }

  // A file uploaded with a Gemini prompt (live 2026-12). An image preview's alt
  // text is a generic localized label and its src a session blob, so it becomes
  // a bare image placeholder; another file keeps its name when the card shows it.
  function renderGeminiFilePreview(node) {
    if (queryOne(node, "img[data-test-id='uploaded-img'], img.preview-image")) {
      return "[image]\n\n";
    }
    // The card's button is labelled with the full file name (live 2026-12); its
    // visible text shows the name and the type apart.
    const labelled = queryOne(node, "[aria-label]");
    const fullName = cleanInline(attr(labelled, "aria-label"));
    const nameNode = queryOne(node, "[data-test-id='file-name']") || queryOne(node, "[class*='file-name']");
    const textOf = (selector) => {
      const element = queryOne(node, selector);
      return element ? element.textContent : "";
    };
    const name = firstNonEmpty(
      /\.[A-Za-z0-9]{1,8}$/.test(fullName) ? fullName : "",
      attr(nameNode, "title"),
      fileNameWithType(textOf("[data-test-id='filename-label']"), textOf("[data-test-id='extension-label']")),
      fileNameWithType(nameNode ? nameNode.textContent : "", textOf("[class*='file-type']")),
    );
    return `[Attachment: ${escapeLinkLabel(name || "file")}]\n\n`;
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
    const cellState = { ...state, inTable: true };
    const rows = queryAll(node, "tr")
      .map((row) => directChildren(row).filter((cell) => cell.localName === "th" || cell.localName === "td"))
      .filter((cells) => cells.length > 0)
      .map((cells) =>
        cells.map((cell) =>
          // A row must stay on one line: join a cell's blocks with <br>.
          escapeTableCell(cleanInline(renderChildren(cell, cellState)).replace(/[ \t]*\n+[ \t]*/g, tableLineBreak(state))),
        ),
      );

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
    // Extracted headings must keep the label style they were normalized against.
    const boldTurnLabels = typeof conversation.boldTurnLabels === "boolean"
      ? conversation.boldTurnLabels
      : !conversation.headingsNormalized && !!options.boldTurnLabels;
    const lines = [
      renderAtxHeading(1, conversation.title || "Conversation"),
      "",
      `- Source: ${conversation.url}`,
      `- Exported: ${exportedAt}`,
      `- Site: ${conversation.site ? conversation.site.label : "Unknown"}`,
      "",
    ];

    groupMessagesByRound(conversation.messages || []).forEach((round, index) => {
      const roundHeading = boldTurnLabels
        ? `**Round ${index + 1}**`
        : renderAtxHeading(ROUND_HEADING_LEVEL, `Round ${index + 1}`);
      lines.push(roundHeading, "");
      for (const message of round) {
        const turnHeading = boldTurnLabels
          ? `**${cleanInline(message.role)}**`
          : renderAtxHeading(TURN_HEADING_LEVEL, message.role);
        const content = !message.markdown
          ? "_(empty message)_"
          : conversation.headingsNormalized
            ? message.markdown
            : normalizeMessageHeadings(message.markdown, boldTurnLabels);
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

  // With bold labels the only heading above a message is the title.
  function normalizeMessageHeadings(markdown, boldTurnLabels) {
    return normalizeMarkdownHeadingLevels(markdown, boldTurnLabels ? 1 : TURN_HEADING_LEVEL);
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
    // Headings are only ever shifted down: the line scan misses headings deep in
    // list items, and lifting the ones it finds could put them above those.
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

  // Fences are recognised behind blockquote markers and at any indentation (list
  // item content), not just at the top level: the only consumers are passes that
  // must *not* touch fenced text, so over-protecting is the safe failure.
  function splitContainerPrefix(line) {
    const text = String(line || "");
    const quotes = /^(?:[ \t]*>[ \t]?)*/.exec(text)[0];
    const indent = /^[ \t]*/.exec(text.slice(quotes.length))[0];
    return {
      prefix: quotes + indent,
      quoteDepth: (quotes.match(/>/g) || []).length,
      indent: indent.length,
      rest: text.slice(quotes.length + indent.length),
    };
  }

  function readFenceOpening(line) {
    const { prefix, quoteDepth, indent, rest } = splitContainerPrefix(line);
    const match = rest.match(/^(`{3,}|~{3,})(.*)$/);
    if (!match || (match[1][0] === "`" && match[2].includes("`"))) {
      return null;
    }
    return { character: match[1][0], length: match[1].length, prefix, quoteDepth, indent };
  }

  // A closer only counts in the opener's own container: same blockquote depth
  // and no deeper than the opener's indentation allows. A "> ```" line inside a
  // top-level fence is code content, not a closer.
  function isFenceClosing(line, fence) {
    const container = splitContainerPrefix(line);
    if (
      container.quoteDepth !== (fence.quoteDepth || 0) ||
      container.indent > (fence.indent || 0) + 3
    ) {
      return false;
    }
    const match = container.rest.match(/^(`+|~+)[ \t]*$/);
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

  // format "html" gives the name an .html extension: a template's own ".md"
  // becomes ".html", so one template serves both formats.
  function createFilename(title, siteId, date = new Date(), template, format = "markdown") {
    const name = createMarkdownFilename(title, siteId, date, template);
    if (format !== "html") {
      return name;
    }
    if (/\.html?$/i.test(name.replace(/\.md$/i, ""))) {
      return name.replace(/\.md$/i, "");
    }
    return `${name.replace(/\.md$/i, "")}.html`;
  }

  function createMarkdownFilename(title, siteId, date, template) {
    const timestamp = toTimestamp(date instanceof Date ? date : new Date(date));
    const safeTitle =
      sanitizeFilenameSegment(truncateCodePoints(sanitizeFilenameSegment(title || "conversation"), 80)) ||
      "conversation";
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
    const adapter = SITE_ADAPTERS[site.id] || SITE_ADAPTERS.chatgpt;
    return shownTurns(adapter.listTurns(doc));
  }

  // A single-page site may keep the conversation it showed before mounted but
  // hidden, so that going back is instant (ChatGPT, 2026-12: the previous page
  // stays under an ancestor with an inline "display: none !important", in a
  // page marked data-app-shell-active-page="false"). Its turns are not part of
  // the conversation on screen. Only attributes and inline styles are read (no
  // layout), so the check is cheap on every collector pass and works without
  // a renderer. A turn hidden by an inline style is dropped only when others
  // are shown, in case a site hides the whole conversation for a moment.
  const INACTIVE_PAGE_SELECTOR = "[data-app-shell-active-page='false']";

  // A test of a node and its ancestors: "inactive" (a page kept for going
  // back), else "hidden" (an inline display: none), else null. Each element is
  // read once per test, so a pass over all turns stays linear.
  // An element's own style attribute hides it: the declaration that wins
  // ("display: none; display: block" shows it), as the browser parsed it.
  function inlineDisplayNone(element) {
    const style = element.style;
    if (style && typeof style.display === "string") return style.display.trim().toLowerCase() === "none";
    const declarations = [...attr(element, "style").matchAll(/(?:^|;)\s*display\s*:\s*([^;!]+)(!\s*important)?/gi)];
    const important = declarations.filter((match) => match[2]);
    const winner = (important.length > 0 ? important : declarations).pop();
    return Boolean(winner) && winner[1].trim().toLowerCase() === "none";
  }

  function hiddenPageTest() {
    const memo = new Map();
    const own = (element) => (matchesSelector(element, INACTIVE_PAGE_SELECTOR) ? "inactive"
      : inlineDisplayNone(element) ? "hidden" : null);
    const stronger = (a, b) => (a === "inactive" || b === "inactive" ? "inactive" : a || b || null);
    return (node) => {
      const path = [];
      let found = null;
      for (let element = node; element && element.nodeType === ELEMENT_NODE; element = element.parentElement) {
        if (memo.has(element)) {
          found = memo.get(element);
          break;
        }
        path.push(element);
      }
      for (let index = path.length - 1; index >= 0; index -= 1) {
        found = stronger(found, own(path[index]));
        memo.set(path[index], found);
      }
      return found;
    };
  }

  function shownTurns(turns) {
    if (!Array.isArray(turns) || turns.length === 0) {
      return turns;
    }
    const hiddenBy = hiddenPageTest();
    const active = turns.filter((turn) => !turn || !turn.node || hiddenBy(turn.node) !== "inactive");
    const shown = active.filter((turn) => !turn || !turn.node || !hiddenBy(turn.node));
    return shown.length > 0 ? shown : active;
  }

  function stableSignature(node, prefix) {
    const id = attr(node, "data-message-id") || attr(node, "data-turn-id") || attr(node, "id");
    if (id && id.trim().length > 0) {
      return `${prefix}:id:${id.trim()}`;
    }
    return "";
  }

  function textSignature(node, prefix) {
    let text = normalizeText(node.textContent || "").trim().slice(0, 240);
    if (text.length === 0) {
      // Image, math and visual sources can be substantive without any text.
      // Equal content still needs the collector's neighbour proof, so keep :t:.
      const sources = [node, ...queryAll(node, "img, [data-latex], [data-tex], [data-math], [data-math-source], iframe, canvas")]
        .map((element) => matchesSelector(element, "img")
          ? ["img", attr(element, "src"), attr(element, "data-src"), attr(element, "alt"), attr(element, "title")]
          : matchesSelector(element, "iframe, canvas")
            ? (isExportedVisual(element) ? [element.localName, "visual", attr(element, "title"), attr(element, "aria-label"), attr(element, "src")] : [""])
            : ["math", attr(element, "data-latex"), attr(element, "data-tex"), attr(element, "data-math"), attr(element, "data-math-source")])
        .filter((source) => source.slice(1).some((value) => value.trim()));
      if (sources.length === 0) return "";
      text = JSON.stringify(sources);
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
    // A scroll class alone is not enough (responsive variants such as
    // md:overflow-y-auto may not apply, and a wrapper can carry the class without
    // overflowing): picking a container that cannot scroll leaves the real
    // scroller untouched and a virtualized list only half captured.
    const overflows = scrollHeight > clientHeight + 2;
    const scrollableStyle = /^(auto|scroll|overlay)$/.test(overflowY);
    return overflows && (hasScrollClass || scrollableStyle);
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
    // The turn node itself counts too (a turn can be a bare <img>), as it does
    // for textSignature; otherwise a changed root source keeps a stale clone.
    const withRoot = (selector) => [node, ...queryAll(node, selector)].filter((element) => matchesSelector(element, selector));
    const media = withRoot("img")
      // Every attribute renderImage emits, or a change to it keeps a stale clone.
      .map((image) => [attr(image, "src"), attr(image, "data-src"), attr(image, "alt"), attr(image, "title")].join("\u0000"))
      .join("\u0001");
    // Math-source attributes (Gemini's data-math et al.) can be hydrated after the
    // first capture pass without changing the rendered text. Hash them too, or the
    // registry keeps a stale clone and the export loses the recovered TeX source.
    // The display flags decide between $…$ and a $$ block (ChatGPT's wrapper sets
    // data-math-display), so a flag flipped with the same TeX must refresh too.
    const math = withRoot("[data-latex], [data-tex], [data-math], [data-math-source]")
      .map((el) => [
        attr(el, "data-latex"), attr(el, "data-tex"), attr(el, "data-math"), attr(el, "data-math-source"),
        attr(el, "data-display"), attr(el, "data-math-display"),
        // Display can also come from a class (Gemini's math-inline/math-block).
        isDisplayMath(el) ? "display" : "",
      ].join("\u0000"))
      .join("\u0001");
    // Link destinations and the labels an empty link falls back to are exported
    // but not part of the text (a citation chip can get its final URL or its
    // site name after it first renders).
    const links = withRoot("a[href]")
      .map((link) => [attr(link, "href"), attr(link, "aria-label"), attr(link, "title"), attr(link, "data-site-name")].join("\u0000"))
      .join("\u0001");
    // Display wrappers around formulas whose source is an annotation (Claude,
    // DeepSeek, ChatGPT): a wrapper added later turns $…$ into a $$ block.
    const displayWrappers = withRoot(".katex-display, .math-display, .display-math, .math-block").length;
    // Upload cards whose exported name comes from an attribute (Gemini; a
    // Claude image chip's label).
    const files = withRoot("[data-test-id='file-name'], [data-test-id='uploaded-file'] [aria-label], [data-testid='file-thumbnail']")
      .map((element) => [attr(element, "title"), attr(element, "aria-label")].join("\u0000"))
      .join("\u0001");
    // A visual (a frame, a canvas, a drawing, a site's visual block) can mount,
    // become visible or get its label after the reply's text has settled. One
    // record per element, so an untitled frame still counts.
    const visuals = withRoot(`iframe, canvas, svg, ${CLAUDE_APP_ROW_SELECTOR}, ${CHATGPT_MODULE_SELECTOR}, ${CHATGPT_CHART_SELECTOR}, ${CHATGPT_MAP_SELECTOR}, ${GEMINI_CANVAS_SELECTOR}`)
      .map((element) => [
        element.localName, attr(element, "title"), attr(element, "aria-label"), attr(element, "aria-labelledby"),
        element.hasAttribute("hidden") ? "hidden" : "", attr(element, "aria-hidden"),
        /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attr(element, "style")) ? "styled-hidden" : "",
        attr(element, "width"), attr(element, "height"), attr(element, "data-conversation-learning-type"),
        // Covers what the attributes above miss: a hidden ancestor, inline sizes.
        isExportedVisual(element) ? "visual" : "",
        // The picture key the HTML export gave it (a recycled node gets a new one).
        attr(element, VISUAL_KEY_ATTRIBUTE),
      ].join("\u0000"))
      .join("\u0001");
    return `${text.length}:${hashString(text)}:${media.length}:${hashString(media)}:${math.length}:${hashString(math)}:${displayWrappers}:${links.length}:${hashString(links)}:${files.length}:${hashString(files)}:${visuals.length}:${hashString(visuals)}`;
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

    // A reversed scroller (ChatGPT's thread is flex-direction: column-reverse)
    // reports scrollTop 0 at the bottom and negative values above it. The scan
    // works in distance from the top and converts only when it reads or moves.
    let reversed = isReversedScroller(win, scroller) === true;
    const scrollRange = () => Math.max(0, Number(scroller.scrollHeight || 0) - Number(scroller.clientHeight || 0));
    const position = () => Number(scroller.scrollTop || 0) + (reversed ? scrollRange() : 0);
    // options.shouldStop() true (the tab opened another conversation): the
    // scan stops before it scrolls or reads again, and leaves the scroll
    // position alone, since the page is no longer the one it read.
    const shouldStop = typeof options.shouldStop === "function" ? options.shouldStop : null;
    let stopped = false;
    const askedToStop = () => {
      try {
        return Boolean(shouldStop && shouldStop());
      } catch (_error) {
        return false;
      }
    };
    const stopIfAsked = () => {
      if (!stopped) {
        stopped = askedToStop();
      }
      if (stopped) {
        throw new Error("The conversation scan was stopped.");
      }
    };
    const moveTo = (offset) => {
      stopIfAsked();
      scrollTo(win, scroller, reversed ? offset - scrollRange() : offset);
    };
    // A responsive layout can switch the scroller to or from column-reverse while
    // the scan runs; positions read the old way are then meaningless.
    const directionChanged = () => {
      const now = isReversedScroller(win, scroller);
      if (now === null || now === reversed) {
        return false;
      }
      reversed = now;
      return true;
    };

    const delayMs = Number.isFinite(options.delayMs) ? options.delayMs : 220;
    const stableSteps = Number.isFinite(options.stableSteps) ? options.stableSteps : 2;
    // Time the top of the history must stay unchanged before scanning down. Sites
    // such as Gemini only render the latest turns and prepend older ones after
    // the list reaches the top, which takes far longer than one scroll delay.
    const topSettleMs = Number.isFinite(options.topSettleMs) ? options.topSettleMs : 0;
    const maxTopMs = Number.isFinite(options.maxTopMs) ? options.maxTopMs : 15000;
    const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
    const originalScrollTop = Number(scroller.scrollTop || 0);

    // Entries are matched to DOM nodes first and signatures second: two turns
    // with identical text (a repeated "continue") are distinct while both are
    // mounted, and only a turn whose previous node has left the DOM (a
    // virtualized remount) may take over an existing entry with its signature.
    const entries = new Set();
    const bySignature = new Map();
    const byNode = new WeakMap();
    // Ordering has two layers. Every pass lists mounted turns in DOM order, and
    // each adjacent pair is recorded as a hard "comes before" constraint. `order`
    // is only the tie-breaker for turns no constraint relates (windows that never
    // overlapped): new turns are inserted next to known neighbours, or first
    // while loading history at the top and last while scanning down.
    const order = [];
    const successors = new Map();
    const addPrecedence = (before, after) => {
      if (before === after) return;
      const set = successors.get(before) || new Set();
      set.add(after);
      successors.set(before, set);
    };
    let revision = 0;
    let turnCount = 0;
    let entrySequence = 0;
    // The first mounted turn: history loading at the top changes it (or the
    // count); a reply still streaming at the bottom changes neither.
    let firstTurnSignature = "";

    // Pictures of visuals (HTML export only): options.captureVisual(element,
    // key) shows the element and screenshots it, resolving to the picture
    // ({ dataUrl, width, height }) or null. A visual the export will show is
    // marked with its key while its turn is captured, so the clone carries the
    // key; it is pictured once, retried once, and a remounted copy of a pictured
    // visual (a virtualized list) is not pictured again. A picture is kept only
    // if the same visual of the same turn is still there after it was taken.
    const captureVisual = typeof options.captureVisual === "function" ? options.captureVisual : null;
    const pictureOptions = { includeThinking: !!options.includeThinking };
    let pictureSiteId = "";
    try {
      const site = detectSite(String((doc.location && doc.location.href) || ""));
      pictureSiteId = site ? site.id : "";
    } catch (_error) {
      pictureSiteId = "";
    }
    const pictures = {};
    const pendingVisuals = new Map();
    // key -> { element, identity } of the visual the picture shows.
    const picturedVisuals = new Map();
    const visualAttempts = new Map();
    const forgetPicture = (key) => {
      picturedVisuals.delete(key);
      visualAttempts.delete(key);
      delete pictures[key];
    };
    const markVisuals = (turn, entry) => {
      findIncludedVisuals(turn.node, turn.role, pictureSiteId, pictureOptions).forEach((visual, index) => {
        const key = `v${entry.id}-${index}`;
        if (visual.getAttribute(VISUAL_KEY_ATTRIBUTE) !== key) {
          visual.setAttribute(VISUAL_KEY_ATTRIBUTE, key);
        }
        const identity = visualIdentityKey(visual);
        const done = picturedVisuals.get(key);
        // A visual inserted before a pictured one in the same turn shifts the
        // keys: the picture belongs to whatever now holds the key only if it is
        // the same visual (a remount leaves the old element disconnected).
        // An app whose frame collapsed since (only its tool row is left) keeps
        // the picture of what it showed; the export checks its title again.
        const movedElsewhere = done && done.element !== visual && done.element.isConnected && contains(turn.node, done.element);
        if (done && (movedElsewhere || (done.identity !== identity && visualPictureElement(visual)))) {
          forgetPicture(key);
        }
        // An app whose frame has not appeared is queued when a later pass
        // finds the frame.
        if (!picturedVisuals.has(key) && (visualAttempts.get(key) || 0) < 2 && visualPictureElement(visual)) {
          pendingVisuals.set(key, { element: visual, entry, turnNode: turn.node, identity });
        }
      });
    };
    // The visual is still the one queued: same element and description, under
    // the same turn, which still shows the same message (a virtualizer can
    // recycle a turn's node, or the visual's, for another message).
    const stillShows = (key, item) => {
      if (!item.element.isConnected || !item.turnNode.isConnected || attr(item.element, VISUAL_KEY_ATTRIBUTE) !== key) {
        return false;
      }
      if (!contains(item.turnNode, item.element) || byNode.get(item.turnNode) !== item.entry) {
        return false;
      }
      if (visualIdentityKey(item.element) !== item.identity) {
        return false;
      }
      const turn = listConversationTurns(doc).find((candidate) => candidate.node === item.turnNode);
      return Boolean(turn) && turn.signature === item.entry.signature;
    };

    const addToSignature = (entry) => {
      const list = bySignature.get(entry.signature) || [];
      list.push(entry);
      bySignature.set(entry.signature, list);
    };
    const removeFromSignature = (entry) => {
      const list = (bySignature.get(entry.signature) || []).filter((item) => item !== entry);
      if (list.length > 0) {
        bySignature.set(entry.signature, list);
      } else {
        bySignature.delete(entry.signature);
      }
    };

    // The entry a turn resolves to without any text ambiguity: its own live node,
    // or its stable id. Used to peek at the successor of a window-edge turn.
    const unambiguousEntry = (turn) => {
      if (!turn) return null;
      const known = byNode.get(turn.node);
      if (known && known.signature === turn.signature) return known;
      if (!isTextSignature(turn.signature)) {
        const list = bySignature.get(turn.signature);
        return list && list.length > 0 ? list[0] : null;
      }
      return null;
    };

    // previousEntry = the already-resolved entry of the turn mounted immediately
    // before this one in the current pass (null at the top edge of the window);
    // nextTurn = the turn mounted immediately after it.
    const resolveEntry = (turn, claimed, previousEntry, nextTurn) => {
      const node = turn.node;
      const known = byNode.get(node);
      if (known && !claimed.has(known)) {
        if (known.signature === turn.signature) {
          return known;
        }
        // Same node, new signature. For text-derived signatures this is a
        // message still streaming past its first 240 characters: follow it. An
        // id/key change means the node was recycled for a different message,
        // which must not overwrite the one it showed before.
        if (isTextSignature(known.signature) && isTextSignature(turn.signature)) {
          removeFromSignature(known);
          known.signature = turn.signature;
          addToSignature(known);
          return known;
        }
      }
      const candidates = (bySignature.get(turn.signature) || []).filter((entry) => !claimed.has(entry));
      // Equal text does not prove identity, and neither does a neighbour with
      // equal text. A detached entry is only taken over when the turn mounted
      // right before this one has been resolved to the very entry recorded as
      // its predecessor — a remount of the same turn in the same place.
      // Otherwise keep a separate occurrence: a duplicate is a smaller failure
      // than silently merging two real messages.
      // When both this turn and the candidate have an observed predecessor, those
      // must be the same entry (a mismatch is proof of a different message).
      // When either side's predecessor is unknown (a window edge, or history
      // prepended above a turn first seen at the top), an unambiguously resolved
      // successor — a retained live node or a stable id — decides instead.
      const nextEntry = unambiguousEntry(nextTurn);
      const provenSame = (entry) => {
        if (entry.previousEntry != null && previousEntry != null) {
          return entry.previousEntry === previousEntry;
        }
        return nextEntry != null && entry.nextEntry === nextEntry;
      };
      const reusable = isTextSignature(turn.signature)
        ? candidates.find((entry) => (!entry.node || !entry.node.isConnected) && provenSame(entry))
        : candidates[0];
      if (reusable) {
        return reusable;
      }
      entrySequence += 1;
      const entry = {
        id: entrySequence,
        signature: turn.signature,
        role: turn.role,
        clone: null,
        fingerprint: null,
        node: null,
        previousEntry: null,
        nextEntry: null,
      };
      entries.add(entry);
      addToSignature(entry);
      return entry;
    };

    const capture = (direction = "down") => {
      stopIfAsked();
      requestPageSourceRefresh(doc);
      const turns = listConversationTurns(doc).filter(
        (turn) => turn.signature && turn.node && typeof turn.node.cloneNode === "function",
      );
      turnCount = turns.length;
      firstTurnSignature = turns.length > 0 ? turns[0].signature : "";
      const claimed = new Set();
      const passEntries = [];
      turns.forEach((turn, index) => {
        const previousEntry = passEntries.length > 0 ? passEntries[passEntries.length - 1] : null;
        const entry = resolveEntry(turn, claimed, previousEntry, turns[index + 1]);
        claimed.add(entry);
        entry.node = turn.node;
        // Keep the last known neighbours; a window edge (null) proves nothing.
        if (previousEntry) {
          entry.previousEntry = previousEntry;
          previousEntry.nextEntry = entry;
          addPrecedence(previousEntry, entry);
        }
        byNode.set(turn.node, entry);
        passEntries.push(entry);
        if (captureVisual) {
          markVisuals(turn, entry);
        }

        const fingerprint = snapshotFingerprint(turn.node);
        if (entry.clone && entry.fingerprint === fingerprint) {
          return;
        }
        let clone;
        try {
          clone = cloneTurnForSnapshot(turn.node);
        } catch (_error) {
          return;
        }
        entry.clone = clone;
        entry.role = turn.role || entry.role;
        entry.fingerprint = fingerprint;
        revision += 1;
      });
      placeInOrder(order, passEntries, direction);
    };

    const report = (passes, phase) => {
      if (!onProgress) return;
      try {
        onProgress({
          passes,
          snapshotCount: entries.size,
          scrollHeight: Number(scroller.scrollHeight || 0),
          phase,
          ...(captureVisual ? { visualsPictured: picturedVisuals.size } : {}),
        });
      } catch (_error) {
        // swallow progress-listener errors so they cannot abort capture
      }
    };

    // Picture the visuals this pass found, then return to the scan position.
    const takePictures = async (passes) => {
      if (!captureVisual || pendingVisuals.size === 0) {
        return;
      }
      const resume = position();
      let moved = false;
      // Before the first picture too, so the reader is asked to keep the tab in
      // view while it is taken.
      report(passes, "visuals");
      for (const [key, item] of [...pendingVisuals]) {
        stopIfAsked();
        pendingVisuals.delete(key);
        // A visual unmounted or recycled since (a virtualized list) is queued
        // again when its turn is captured again.
        if (picturedVisuals.has(key) || !stillShows(key, item)) {
          continue;
        }
        visualAttempts.set(key, (visualAttempts.get(key) || 0) + 1);
        moved = true;
        let picture = null;
        try {
          picture = await captureVisual(item.element, key);
        } catch (_error) {
          picture = null;
        }
        stopIfAsked();
        if (picture && typeof picture === "object" && typeof picture.dataUrl === "string" && stillShows(key, item)) {
          // The description goes with the picture, so the export can check that
          // the box it lands in is this visual's.
          pictures[key] = { ...picture, ...visualIdentity(item.element) };
          picturedVisuals.set(key, { element: item.element, identity: item.identity });
        }
        report(passes, "visuals");
      }
      if (moved) {
        moveTo(resume);
        await waitForQuietDom(doc, win, delayMs);
        stopIfAsked();
      }
    };

    const viewport = () => Number(scroller.clientHeight) || Number(win.innerHeight) || 800;
    const step = () => Math.max(120, Math.floor(viewport() * 0.85));
    const isAtBottom = () => position() + viewport() >= Number(scroller.scrollHeight || 0) - 2;

    try {
      moveTo(0);
      await delay(delayMs);
      capture();
      report(0, "start");

      // Keep re-requesting the top until the history stops growing for
      // topSettleMs (a scroll-anchored prepend moves scrollTop away from 0).
      let historySettled = true;
      if (topSettleMs > 0) {
        const pollMs = Math.max(50, Math.min(delayMs || 250, 250));
        let settledFor = 0;
        // Not the page height: a reply streaming at the bottom grows it for as
        // long as it runs, which would hold this wait open and then report the
        // history as still loading.
        let lastSignature = `${turnCount}:${firstTurnSignature}`;
        for (let waited = 0; waited < maxTopMs && settledFor < topSettleMs; waited += pollMs) {
          if (position() > 2) {
            moveTo(0);
          }
          await delay(pollMs);
          // Anything new up here is older history: without a mounted neighbour
          // to anchor it, it belongs before everything captured so far.
          capture("up");
          const current = `${turnCount}:${firstTurnSignature}`;
          const loading = hasHistoryLoader(doc, scroller);
          if (current !== lastSignature || loading || position() > 2) {
            settledFor = 0;
            lastSignature = current;
            report(0, "history");
          } else {
            settledFor += pollMs;
          }
        }
        // Timing out while history is still loading must not look complete.
        historySettled = settledFor >= topSettleMs;
        moveTo(0);
        await delay(delayMs);
        capture("up");
      }
      // The visuals at the top, before the scan moves on and a virtualized list
      // reuses their nodes.
      await takePictures(0);

      // The pass budget scales with the page instead of a fixed count, so a long
      // conversation is scanned to the end rather than flagged as truncated.
      const explicitMax = Number.isFinite(options.maxPasses) ? options.maxPasses : null;
      const budgetFor = () =>
        explicitMax != null
          ? explicitMax
          : Math.max(80, Math.ceil(Number(scroller.scrollHeight || 0) / step()) * 2 + 20);

      let lastHeight = Number(scroller.scrollHeight || 0);
      let stable = 0;
      let passes = 0;
      let lastSize = entries.size;
      let lastRevision = revision;
      let reachedBottom = false;
      // The page height when the bottom was last reached: a page that then grows
      // by more than a screen has new turns below that bottom.
      let bottomHeight = 0;
      let jumpToBottom = false;
      // Only Kimi is known to put a scroll at the bottom back (see below); a
      // virtualizer showing its first window could otherwise pass for a fully
      // mounted list.
      let bounceSite = false;
      try {
        const site = detectSite(String((doc.location && doc.location.href) || ""));
        bounceSite = Boolean(site && site.id === "kimi");
      } catch (_error) {
        bounceSite = false;
      }

      for (let resumes = 0; ; resumes += 1) {
        while (passes < budgetFor() && stable < stableSteps) {
          passes += 1;
          if (directionChanged()) {
            // Start over from the top. Anything new there is older history, and
            // a bottom reached by the old reading proves nothing.
            moveTo(0);
            await waitForQuietDom(doc, win, delayMs);
            capture("up");
            report(passes, "scroll");
            await takePictures(passes);
            stable = 0;
            reachedBottom = false;
            bottomHeight = 0;
            jumpToBottom = false;
            lastHeight = Number(scroller.scrollHeight || 0);
            lastSize = entries.size;
            lastRevision = revision;
            continue;
          }
          const currentTop = position();
          const totalHeight = Number(scroller.scrollHeight || 0);
          moveTo(jumpToBottom ? totalHeight : Math.min(currentTop + step(), totalHeight));
          const landedAtBottom = isAtBottom();
          const landedAt = position();
          const landedHeight = Number(scroller.scrollHeight || 0);
          // Most passes over a fully rendered page change nothing; wait only until
          // the DOM goes quiet (a virtualized list mounting rows keeps it busy).
          await waitForQuietDom(doc, win, delayMs);
          capture();
          report(passes, "scroll");

          const heightChanged = Number(scroller.scrollHeight || 0) !== lastHeight;
          const grew = entries.size > lastSize;
          const contentChanged = revision > lastRevision;
          // Kimi (2026-11) keeps a saved reading position and puts a programmatic
          // scroll back to it once the list reaches the bottom, before the DOM goes
          // quiet. On a fully mounted list (every turn captured so far is listed in
          // this pass) that landing is the bottom; the next pass jumps straight back
          // there instead of walking down from the saved position again. A
          // virtualized list (which also recycles nodes) must stay at the bottom
          // long enough to mount its last rows, so it gets no such exception.
          const bouncedBack = landedAtBottom && !heightChanged && !isAtBottom() && position() < landedAt - 2;
          const fullyMounted = bounceSite && entries.size === turnCount;
          const atBottom = isAtBottom() || (bouncedBack && fullyMounted);
          jumpToBottom = bouncedBack && fullyMounted;
          const heightNow = Number(scroller.scrollHeight || 0);
          if (atBottom) {
            reachedBottom = true;
            bottomHeight = heightNow;
          } else if (reachedBottom && landedAtBottom) {
            // Still following the bottom while it grows (a reply being written).
            bottomHeight = Math.max(bottomHeight, landedHeight);
          }
          // Grown well below the bottom seen last (a virtualizer enlarging its
          // spacer before it mounts the new rows): that bottom was not the end.
          if (reachedBottom && heightNow > bottomHeight + viewport()) {
            reachedBottom = false;
          }

          if (!heightChanged && !grew && !contentChanged && atBottom) {
            stable += 1;
          } else {
            stable = 0;
          }

          lastHeight = Number(scroller.scrollHeight || 0);
          lastSize = entries.size;
          lastRevision = revision;
          // After the pass's own reading, so the pictures' scrolling cannot
          // disturb its bottom and bounce checks.
          await takePictures(passes);
        }

        // The final jump does not count as reaching the bottom: on a virtualized
        // list it skips every turn between the last pass and the end.
        moveTo(Number(scroller.scrollHeight || 0));
        await delay(delayMs);
        capture();
        report(passes, "finalize");
        await takePictures(passes);

        // More than a screen appeared below the bottom during that last wait (a
        // virtual list loading rows late): the jump skipped them, so scan on from
        // where the scan left off while the budget lasts, else report truncation.
        if (!reachedBottom || Number(scroller.scrollHeight || 0) <= bottomHeight + viewport()) {
          break;
        }
        reachedBottom = false;
        if (resumes >= 3 || passes >= budgetFor()) {
          break;
        }
        stable = 0;
        jumpToBottom = false;
        moveTo(Math.max(0, bottomHeight - viewport()));
        await waitForQuietDom(doc, win, delayMs);
        capture();
        lastHeight = Number(scroller.scrollHeight || 0);
        lastSize = entries.size;
        lastRevision = revision;
      }

      const snapshots = orderByPrecedence(order, successors)
        .filter((entry) => entry.clone)
        .map((entry, seq) => ({ signature: entry.signature, role: entry.role, clone: entry.clone, fingerprint: entry.fingerprint, seq }));

      const stats = {
        didScroll: true,
        originalScrollTop,
        finalScrollHeight: Number(scroller.scrollHeight || 0),
        passes,
        stablePasses: stable,
        snapshotCount: snapshots.length,
        // True only when the scan stopped before it ever reached the bottom —
        // the caller should warn the user that messages may be missing. Content
        // still changing at the bottom (a streaming reply) is reported
        // separately by the caller, not as truncation.
        truncated: !reachedBottom,
        ...(captureVisual ? { visualsPictured: picturedVisuals.size } : {}),
        settled: stable >= stableSteps,
        // Older history was still loading when the top-of-list wait timed out.
        historyIncomplete: !historySettled,
      };

      return { snapshots, stats, ...(captureVisual ? { pictures } : {}) };
    } finally {
      // Always put the user's scroll position back, even when capture fails
      // midway; not on another conversation's page, which the scan may only
      // notice here (it opened during the last wait).
      if (options.restorePosition && !stopped && !askedToStop()) {
        scrollTo(win, scroller, originalScrollTop);
      }
    }
  }

  function isTextSignature(signature) {
    return /:t:/.test(String(signature || ""));
  }

  // Topological order over every observed "A was mounted right before B"
  // constraint, breaking ties (and, should the DOM ever contradict itself, a
  // cycle) by the insertion-order heuristic.
  // Kahn's algorithm with a rank-keyed min-heap: O((n + e) log n), so very long
  // conversations do not stall the page when the export finalizes.
  function orderByPrecedence(order, successors) {
    const rank = new Map(order.map((entry, index) => [entry, index]));
    const indegree = new Map(order.map((entry) => [entry, 0]));
    for (const [, set] of successors) {
      for (const after of set) {
        if (indegree.has(after)) indegree.set(after, indegree.get(after) + 1);
      }
    }
    const heap = createRankHeap(rank);
    for (const entry of order) {
      if (indegree.get(entry) === 0) heap.push(entry);
    }
    const done = new Set();
    const result = [];
    let cursor = 0; // lowest-rank entry not yet emitted (cycle fallback)
    while (result.length < order.length) {
      let next = heap.pop();
      if (next === undefined) {
        // Contradictory evidence formed a cycle: fall back to the heuristic.
        while (done.has(order[cursor])) cursor += 1;
        next = order[cursor];
      }
      if (done.has(next)) continue;
      done.add(next);
      result.push(next);
      for (const after of successors.get(next) || []) {
        if (done.has(after) || !indegree.has(after)) continue;
        const remainingIn = indegree.get(after) - 1;
        indegree.set(after, remainingIn);
        if (remainingIn === 0) heap.push(after);
      }
    }
    return result;
  }

  function createRankHeap(rank) {
    const items = [];
    const less = (a, b) => rank.get(items[a]) < rank.get(items[b]);
    const swap = (a, b) => {
      const held = items[a];
      items[a] = items[b];
      items[b] = held;
    };
    return {
      push(item) {
        items.push(item);
        let index = items.length - 1;
        while (index > 0) {
          const parent = (index - 1) >> 1;
          if (!less(index, parent)) break;
          swap(index, parent);
          index = parent;
        }
      },
      pop() {
        if (items.length === 0) return undefined;
        const top = items[0];
        const last = items.pop();
        if (items.length > 0) {
          items[0] = last;
          let index = 0;
          for (;;) {
            const left = index * 2 + 1;
            const right = left + 1;
            let smallest = index;
            if (left < items.length && less(left, smallest)) smallest = left;
            if (right < items.length && less(right, smallest)) smallest = right;
            if (smallest === index) break;
            swap(index, smallest);
            index = smallest;
          }
        }
        return top;
      },
    };
  }

  // Insert entries first seen in this pass next to their known neighbours from
  // the same pass (the pass lists turns in DOM order). A window that shares no
  // turn with anything known goes to the end while scanning down and to the
  // front while loading history at the top. This is only the tie-breaker; the
  // observed adjacencies (orderByPrecedence) decide wherever they apply.
  function placeInOrder(order, passEntries, direction = "down") {
    const known = new Set(order);
    let anchor = null;
    passEntries.forEach((entry, index) => {
      if (known.has(entry)) {
        anchor = entry;
        return;
      }
      let insertAt;
      if (anchor) {
        insertAt = order.indexOf(anchor) + 1;
      } else {
        const following = passEntries.slice(index + 1).find((candidate) => known.has(candidate));
        insertAt = following ? order.indexOf(following) : direction === "up" ? 0 : order.length;
      }
      order.splice(insertAt, 0, entry);
      known.add(entry);
      anchor = entry;
    });
  }

  // Resolve once no DOM mutation has happened for quietMs, or after maxMs at the
  // latest. Falls back to a plain delay where MutationObserver is unavailable.
  function waitForQuietDom(doc, win, maxMs, quietMs = 120) {
    const Observer = win && win.MutationObserver;
    const target = doc && (doc.body || doc.documentElement);
    if (maxMs <= quietMs || typeof Observer !== "function" || !target) {
      return delay(maxMs);
    }
    return new Promise((resolve) => {
      let quietTimer = null;
      let maxTimer = null;
      let observer = null;
      const finish = () => {
        clearTimeout(quietTimer);
        clearTimeout(maxTimer);
        if (observer) observer.disconnect();
        resolve();
      };
      try {
        observer = new Observer(() => {
          clearTimeout(quietTimer);
          quietTimer = setTimeout(finish, quietMs);
        });
        observer.observe(target, { childList: true, subtree: true, characterData: true });
      } catch (_error) {
        observer = null;
      }
      quietTimer = setTimeout(finish, quietMs);
      maxTimer = setTimeout(finish, maxMs);
    });
  }

  // A progress indicator above the first mounted turn is the history loader.
  // Indicators elsewhere (a streaming reply at the bottom, a sidebar) must not
  // hold the top-of-list wait open.
  // Only visible indicators inside the conversation's own scroller count; for a
  // page-level scroller, only those inside the turn list's container (a header
  // loading bar must not stall every export).
  function hasHistoryLoader(doc, scroller) {
    const firstTurn = listConversationTurns(doc).find((turn) => turn && turn.node);
    const isPageScroller =
      !scroller || scroller === doc.scrollingElement || scroller === doc.documentElement || scroller === doc.body;
    // For a page-level scroller, search the conversation's main region (loaders
    // often sit in a wrapper above the row list), which still excludes headers.
    const mainRegion = firstTurn ? closestWithin(firstTurn.node, "main, [role='main']", null) : null;
    const root = !isPageScroller && typeof scroller.querySelectorAll === "function"
      ? scroller
      : mainRegion || (firstTurn && firstTurn.node.parentElement) || null;
    if (!root) {
      return false;
    }
    return queryAll(root, "[role='progressbar'], mat-progress-spinner, mat-spinner").some(
      (indicator) =>
        (!firstTurn || compareNodePosition(indicator, firstTurn.node) < 0) &&
        !(indicator.hidden || attr(indicator, "aria-hidden") === "true"),
    );
  }

  // An element scroller takes the target as given: above the bottom of a
  // reversed scroller it is negative, and the browser clamps it to the range.
  // Asks scripts the extension put in the page's own world (src/page-math-sources.js)
  // to refresh what they copied into the DOM, right before turns are cloned. A plain
  // DOM event: dispatch is synchronous, crosses from the isolated world to the
  // page's, and does nothing when no such script listens.
  const PAGE_SOURCE_REFRESH_EVENT = "chat-markdown-exporter:refresh-sources";

  function requestPageSourceRefresh(doc) {
    try {
      const view = doc && doc.defaultView;
      if (view && typeof view.CustomEvent === "function" && typeof doc.dispatchEvent === "function") {
        doc.dispatchEvent(new view.CustomEvent(PAGE_SOURCE_REFRESH_EVENT));
      }
    } catch (_error) {
      // best effort: the page keeps whatever sources it already has
    }
  }

  function scrollTo(win, scroller, top) {
    const target = Number(top) || 0;
    const ownerDocument = scroller && scroller.ownerDocument;
    const isDocumentScroller =
      !ownerDocument ||
      scroller === ownerDocument.scrollingElement ||
      scroller === ownerDocument.documentElement ||
      scroller === ownerDocument.body;

    // Only the vertical position moves; the reader's horizontal one stays.
    if (!isDocumentScroller) {
      if (typeof scroller.scrollTo === "function") {
        try {
          scroller.scrollTo({ left: Number(scroller.scrollLeft) || 0, top: target, behavior: "auto" });
          return;
        } catch (_error) {
          // fall through to assigning scrollTop for minimal DOM implementations
        }
      }
      scroller.scrollTop = target;
      return;
    }

    if (win && typeof win.scrollTo === "function") {
      win.scrollTo(Number(win.scrollX != null ? win.scrollX : win.pageXOffset) || 0, Math.max(0, target));
    } else if (scroller) {
      scroller.scrollTop = Math.max(0, target);
    }
  }

  // flex-direction: column-reverse puts the scroll origin at the bottom (Chrome
  // reports scrollTop 0 there and negative values above). A page-level scroller
  // is never treated as reversed. Returns null when it cannot tell: without a
  // computed style, a scrollTop of 0 fits both directions (the bottom of a
  // reversed scroller, the top of a normal one).
  function isReversedScroller(win, scroller) {
    const ownerDocument = scroller && scroller.ownerDocument;
    if (!ownerDocument || scroller === ownerDocument.scrollingElement ||
      scroller === ownerDocument.documentElement || scroller === ownerDocument.body) {
      return false;
    }
    if (Number(scroller.scrollTop || 0) < 0) {
      return true;
    }
    let style = null;
    try {
      style = win && typeof win.getComputedStyle === "function" ? win.getComputedStyle(scroller) : null;
    } catch (_error) {
      style = null;
    }
    if (!style) {
      return Number(scroller.scrollTop || 0) > 0 ? false : null;
    }
    return /flex/.test(String(style.display || "")) && String(style.flexDirection || "") === "column-reverse";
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
    // A ChatGPT activity step has no hook of its own (see isChatGptActivityStep);
    // its header alone matches the list above, which would leave the panel.
    if (!includeThinking && isChatGptActivityStep(node)) {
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

  // Text, math source, an image, or a visible frame or canvas that exports as a
  // visual (an image-only or visual-only segment is still content; a hidden
  // loader frame is not).
  function hasSubstantiveContent(node) {
    return (
      cleanInline(node && node.textContent).length > 0 ||
      matchesSelector(node, "img") ||
      queryAll(node, "[data-latex], [data-tex], [data-math], annotation[encoding*='tex'], img").length > 0 ||
      [node, ...queryAll(node, "iframe, canvas")].some(
        (element) => matchesSelector(element, "iframe, canvas") && isExportedVisual(element),
      )
    );
  }

  function isExportedVisual(element) {
    const visual = describeVisual(element);
    return Boolean(visual) && visual !== VISUAL_SKIP;
  }

  // The HTML export pictures each visual (src/content-script.js takes a
  // screenshot of it). The collector marks a visual with this key, its turn's
  // entry and its place among the turn's visuals, so the snapshot clone and the
  // picture find each other.
  const VISUAL_KEY_ATTRIBUTE = "data-chat-exporter-visual";

  // The outermost exported visuals inside a turn, in document order.
  function findExportedVisuals(root) {
    const candidates = queryAll(root, `iframe, canvas, svg, ${CLAUDE_APP_ROW_SELECTOR}, ${CHATGPT_MODULE_SELECTOR}, ${CHATGPT_CHART_SELECTOR}, ${CHATGPT_MAP_SELECTOR}, ${GEMINI_CANVAS_SELECTOR}`)
      .filter(isExportedVisual);
    return candidates.filter((node) => !candidates.some((other) => other !== node && contains(other, node)));
  }

  // The exported visuals of a live turn that the export will show: inside the
  // message segments the site's adapter keeps, and not inside anything the
  // renderer drops (a thinking panel while thinking is left out, UI chrome).
  function findIncludedVisuals(turnNode, role, siteId, renderOptions = {}) {
    const visuals = findExportedVisuals(turnNode);
    if (visuals.length === 0) {
      return visuals;
    }
    const adapter = SITE_ADAPTERS[siteId] || SITE_ADAPTERS.chatgpt;
    let segments;
    try {
      // A single-node message is narrowed to its content root, as the
      // renderer does (renderMessageMarkdown).
      segments = adapter
        .refine(turnNode, role, renderOptions)
        .flatMap((message) => (message.nodes && message.nodes.length > 0 ? message.nodes : [message.node && findContentNode(message.node)]))
        .filter(Boolean);
    } catch (_error) {
      // Unknown which visuals the export shows: picture none.
      return [];
    }
    const state = { includeThinking: !!renderOptions.includeThinking };
    return visuals.filter((visual) => {
      const segment = segments.find((candidate) => candidate === visual || contains(candidate, visual));
      if (!segment) {
        return false;
      }
      for (let node = visual; node; node = node === segment ? null : node.parentElement) {
        if (isRemovableNode(node, state)) {
          return false;
        }
      }
      return true;
    });
  }

  // A visual's title and kind as its box shows them (see renderVisual).
  function visualIdentity(node) {
    const visual = describeVisual(node);
    const described = visual && visual !== VISUAL_SKIP ? visual : {};
    return {
      title: cleanInline(String(described.title || "untitled").replace(/\p{Co}/gu, "").replace(/\s+/g, " ")) || "untitled",
      kind: cleanInline(String(described.kind || "").replace(/\p{Co}/gu, "").replace(/\s+/g, " ")),
    };
  }

  // The description plus what is drawn: a frame's source tells two frames with
  // the same title apart (and a frame reused for another app).
  function visualIdentityKey(node) {
    const { title, kind } = visualIdentity(node);
    const drawing = visualPictureElement(node);
    const source = drawing ? attr(drawing, "src") || attr(drawing, "data-src") : "";
    return `${title}\u0000${kind}\u0000${source}`;
  }

  // The element whose pixels are the visual: a chart's drawing (its title and
  // notes are exported as text), an app's frame, or the visual itself. An app
  // without a frame (a collapsed "Used <app>" row, an app that did not load)
  // has nothing drawn to picture: null.
  function visualPictureElement(node) {
    if (matchesSelector(node, CHATGPT_CHART_SELECTOR)) {
      return queryOne(node, "[role='img']") || queryOne(node, "svg") || node;
    }
    if (matchesSelector(node, `${CLAUDE_APP_ROW_SELECTOR}, ${GEMINI_CANVAS_SELECTOR}`)) {
      return queryOne(node, "iframe");
    }
    // A map: the map and its markers, without the widget's buttons.
    if (matchesSelector(node, CHATGPT_MAP_SELECTOR)) {
      return queryOne(node, "[data-testid='chatgpt-map-canvas']") || node;
    }
    return node;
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

  // Nearest ancestor-or-self matching selector, not looking past boundary.
  function closestWithin(node, selector, boundary) {
    let current = node;
    while (current && current.nodeType === ELEMENT_NODE) {
      if (matchesSelector(current, selector)) {
        return current;
      }
      if (current === boundary) {
        return null;
      }
      current = current.parentElement;
    }
    return null;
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
  // Private-use code points, except U+F8FF (the Apple logo, which people type).
  const PRIVATE_USE_RE = /(?!\uF8FF)\p{Co}/gu;
  // Gemini's citation markers: below the Powerline glyphs (U+E0A0...) that
  // terminal-font explanations use.
  const GEMINI_MARKER_RE = /[\uE000-\uE07F\uE800-\uE87F]/g;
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
  // Rendered code is opaque (placeholders) at this point; the fence tracking only
  // protects fences typed verbatim in user text. Inter-block whitespace no longer
  // leaks indentation (renderChildren drops it), so leading spaces are kept: in
  // verbatim user text they are content.
  function cleanMessageMarkdown(markdown) {
    const whitespaceCleaned = mapMarkdownOutsideFences(markdown, (line) => line.replace(/[ \t]+$/g, ""));
    return collapseBlankLinesOutsideFences(whitespaceCleaned).replace(/^\n+|\s+$/g, "");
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
    // A hard break at either edge of a block would render as a literal "\".
    const cleaned = cleanInline(value)
      .replace(/^(?:\u0002\s*)+/, "")
      .replace(/(?:\s*\u0002)+$/, "")
      .trim();
    return cleaned ? `${cleaned}\n\n` : "";
  }

  // Emphasis markers must hug their content, so move any edge whitespace outside
  // them instead of dropping it ("<b>note: </b>text" -> "**note:** text").
  // In the HTML export a span becomes a pair of tokens instead of its markers:
  // CommonMark's flanking rules drop or mispair "**" next to punctuation
  // ("这是**“重点”**内容"), and the page should show what the site showed. A span
  // across a blank line keeps its markers, so a pair never straddles two blocks.
  function wrapInline(marker, value, state = {}, tag = "") {
    const raw = String(value || "");
    const cleaned = cleanInline(raw);
    if (!cleaned) {
      return /\s/.test(raw) ? " " : "";
    }
    const lead = /^\s/.test(raw) ? " " : "";
    const trail = /\s$/.test(raw) ? " " : "";
    const [open, close] = state.htmlTokens && tag && !/\n[ \t]*\n/.test(cleaned)
      ? htmlTagTokens(state, tag)
      : [marker, marker];
    return `${lead}${open}${cleaned}${close}${trail}`;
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

  // Strip only the page's own trailing site suffix (" - Claude", " | Kimi AI 官网"):
  // the last separator, followed by a site name and no further separators, so a
  // title that merely mentions a site name keeps its text.
  function cleanTitle(title) {
    return (
      cleanInline(title).replace(
        /\s+[-–—|]\s+(?:ChatGPT|Claude|Kimi|DeepSeek|Google Gemini|Gemini)\b[^-–—|]*$/i,
        "",
      ) || "Conversation"
    );
  }

  function titleCase(value) {
    return String(value || "")
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (letter) => letter.toUpperCase());
  }

  // Chrome rejects the whole download ("Invalid filename") unless every path
  // segment passes net::IsSafePortableRelativePath: no control (Cc) or format
  // (Cf: ZWJ in emoji sequences, ZWSP, bidi marks, soft hyphen) characters, no
  // noncharacters or lone surrogates, no reserved ASCII, nothing starting or
  // ending with whitespace, "." or "~", and no Windows reserved device names.
  function sanitizeFilenameSegment(value) {
    const collapsed = String(value || "")
      .replace(NBSP_RE, " ")
      // Format characters are invisible, so drop them rather than leave a gap.
      .replace(/\p{Cf}+/gu, "")
      .replace(/[\p{Cc}\p{Cs}\p{Noncharacter_Code_Point}]+/gu, " ")
      .replace(/[<>:"/\\|?*~]+/g, " ")
      .trim()
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "");
    return collapsed.replace(/^(con|prn|aux|nul|clock\$|com[0-9¹²³]|lpt[0-9¹²³])(?=\.|$)/i, "$1_");
  }

  // Truncate by code point so an emoji's surrogate pair is never split.
  function truncateCodePoints(value, limit) {
    return Array.from(String(value || "")).slice(0, limit).join("");
  }

  function toTimestamp(date) {
    const value = date instanceof Date ? date : new Date(date);
    return value.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  }

  function escapeLinkLabel(label) {
    // Skip brackets that text escaping already handled.
    return String(label || "").replace(/(?<!\\)[[\]]/g, "\\$&");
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
    hasContentCards,
    listConversationTurns,
    serializeMarkdown,
    visualPictureElement,
    // The attribute that names each exported visual on the page (and in the
    // export's tokens); the HTML export finds a Gemini app's chip by it.
    visualKeyAttribute: VISUAL_KEY_ATTRIBUTE,
    // Not part of the extension contract; exposed so tests can exercise pure
    // helpers at scales that would be impractical through a DOM.
    __internals: { orderByPrecedence },
  };
});
