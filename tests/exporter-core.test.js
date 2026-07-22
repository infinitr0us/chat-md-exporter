const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const exporter = require("../src/exporter-core.js");
const { doc, el, text, p, mathTex, JSDOM } = require("./dom-helpers.js");

test("detectSite supports ChatGPT, legacy ChatGPT, Claude, and rejects unsupported pages", () => {
  assert.equal(exporter.detectSite("https://chatgpt.com/c/abc").id, "chatgpt");
  assert.equal(exporter.detectSite("https://chat.openai.com/c/abc").id, "chatgpt");
  assert.equal(exporter.detectSite("https://claude.ai/chat/abc").id, "claude");
  assert.equal(exporter.detectSite("https://example.com/c/abc"), null);
});

test("extracts a ChatGPT conversation with Markdown structure and math delimiters", () => {
  const fixture = doc("https://chatgpt.com/c/math-chat", "Math discussion", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [
        p([text("Explain "), mathTex("E=mc^2"), text(" briefly.")]),
      ]),
      el("article", { "data-message-author-role": "assistant" }, [
        p([text("Inline: "), mathTex("a^2+b^2=c^2"), text(".")]),
        mathTex(String.raw`\int_0^1 x^2 dx = \frac{1}{3}`, true),
        el("pre", {}, [
          el("code", { class: "language-js" }, [text("const x = 1;\nconsole.log(x);")]),
        ]),
        el("ul", {}, [el("li", {}, [text("first item")]), el("li", {}, [text("second item")])]),
        p([text("See "), el("a", { href: "https://example.com" }, [text("reference")]), text(".")]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-04-30T12:00:00.000Z",
  });

  assert.equal(conversation.messages.length, 2);
  assert.equal(conversation.messages[0].role, "User");
  assert.equal(conversation.messages[1].role, "Assistant");
  assert.match(markdown, /^# Math discussion/m);
  assert.match(markdown, /## Round 1/);
  assert.match(markdown, /### User/);
  assert.match(markdown, /\$E=mc\^2\$/);
  assert.match(markdown, /### Assistant/);
  assert.match(markdown, /\$a\^2\+b\^2=c\^2\$/);
  assert.match(markdown, /\$\$\n\\int_0\^1 x\^2 dx = \\frac\{1\}\{3\}\n\$\$/);
  assert.match(markdown, /```js\nconst x = 1;\nconsole\.log\(x\);\n```/);
  assert.match(markdown, /- first item/);
  assert.match(markdown, /\[reference\]\(https:\/\/example\.com\)/);
});

test("serializes multi-turn conversations as user/assistant rounds", () => {
  const markdown = exporter.serializeMarkdown(
    {
      site: { id: "chatgpt", label: "ChatGPT" },
      title: "Round structure",
      url: "https://chatgpt.com/c/rounds",
      warnings: [],
      messages: [
        { role: "User", markdown: "First question" },
        { role: "Assistant", markdown: "First answer" },
        { role: "User", markdown: "Second question" },
        { role: "Assistant", markdown: "Second answer" },
      ],
    },
    { exportedAt: "2026-04-30T12:00:00.000Z" },
  );

  assert.match(markdown, /## Round 1\n\n### User\n\nFirst question\n\n### Assistant\n\nFirst answer/);
  assert.match(markdown, /## Round 2\n\n### User\n\nSecond question\n\n### Assistant\n\nSecond answer/);
  assert.ok(markdown.indexOf("## Round 1") < markdown.indexOf("## Round 2"));
});

test("normalizes message headings beneath generated turn headings", () => {
  const markdown = exporter.serializeMarkdown(
    {
      site: { id: "chatgpt", label: "ChatGPT" },
      title: "Heading hierarchy",
      url: "https://chatgpt.com/c/headings",
      warnings: [],
      messages: [
        {
          role: "User",
          markdown: [
            "# User section",
            "",
            "### User detail",
            "",
            "> ## Quoted section",
            "",
            "```md",
            "# code sample heading",
            "```",
          ].join("\n"),
        },
        { role: "Assistant", markdown: "#### Already nested\n\n###### Deepest" },
      ],
    },
    { exportedAt: "2026-04-30T12:00:00.000Z" },
  );

  assert.match(markdown, /^## Round 1$/m);
  assert.match(markdown, /^### User$/m);
  assert.match(markdown, /^#### User section$/m);
  assert.match(markdown, /^###### User detail$/m);
  assert.match(markdown, /^> ##### Quoted section$/m);
  assert.match(markdown, /```md\n# code sample heading\n```/);
  assert.match(markdown, /^### Assistant$/m);
  assert.match(markdown, /^#### Already nested$/m);
  assert.match(markdown, /^###### Deepest$/m);
  assert.doesNotMatch(markdown, /^# User section$/m);
});

test("strips insignificant leading whitespace that DOM inter-block text nodes leak before headings", () => {
  // Real ChatGPT/Claude markup separates block elements with whitespace-only text
  // nodes and nests them in wrapper divs. Those leak as leading spaces before the
  // next block; once they exceed three the heading would be demoted to a code block.
  const deeplyNestedHeading = el("div", {}, [
    text("\n  "),
    el("div", {}, [
      text("\n  "),
      el("div", {}, [
        text("\n  "),
        el("div", {}, [text("\n  "), el("h3", {}, [text("Deeply nested heading")]), text("\n  ")]),
        text("\n  "),
      ]),
      text("\n  "),
    ]),
    text("\n  "),
  ]);

  const fixture = doc("https://chatgpt.com/c/ws-headings", "Whitespace headings", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [p([text("Question")])]),
      el("article", { "data-message-author-role": "assistant" }, [
        p([text("Intro paragraph.")]),
        text("\n      "),
        el("h1", {}, [text("Top section")]),
        text("\n      "),
        el("h2", {}, [text("Subsection")]),
        text("\n      "),
        deeplyNestedHeading,
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-04-30T12:00:00.000Z",
  });

  // No heading line may carry leading whitespace before its '#' marker.
  for (const line of markdown.split("\n")) {
    assert.doesNotMatch(line, /^[ \t]+#{1,6}[ \t]/, `heading kept leading whitespace: ${JSON.stringify(line)}`);
  }
  // Shallowest content heading (h1) is shifted beneath the level-3 turn heading,
  // relative depth preserved, and the deeply nested h3 survives as a real heading.
  assert.match(markdown, /^### Assistant$/m);
  assert.match(markdown, /^#### Top section$/m);
  assert.match(markdown, /^##### Subsection$/m);
  assert.match(markdown, /^###### Deeply nested heading$/m);
});

test("round grouping puts assistant-leading messages into the first round, not a stray round", () => {
  const markdown = exporter.serializeMarkdown(
    {
      site: { id: "claude", label: "Claude" },
      title: "Assistant-led",
      url: "https://claude.ai/chat/a",
      warnings: [],
      messages: [
        { role: "Assistant", markdown: "Hi! How can I help?" },
        { role: "User", markdown: "Tell me a joke" },
        { role: "Assistant", markdown: "Why did the chicken..." },
      ],
    },
    { exportedAt: "2026-04-30T12:00:00.000Z" },
  );

  assert.match(markdown, /## Round 1\n\n### Assistant\n\nHi! How can I help\?/);
  assert.match(markdown, /## Round 2\n\n### User\n\nTell me a joke\n\n### Assistant\n\nWhy did the chicken/);
  assert.ok(!/## Round 3/.test(markdown));
});

test("round grouping handles consecutive user turns without inserting an empty round", () => {
  const markdown = exporter.serializeMarkdown(
    {
      site: { id: "chatgpt", label: "ChatGPT" },
      title: "Edits",
      url: "https://chatgpt.com/c/edits",
      warnings: [],
      messages: [
        { role: "User", markdown: "First draft" },
        { role: "User", markdown: "Refined draft" },
        { role: "Assistant", markdown: "Got it." },
      ],
    },
    { exportedAt: "2026-04-30T12:00:00.000Z" },
  );

  assert.match(markdown, /## Round 1\n\n### User\n\nFirst draft\n\n### User\n\nRefined draft\n\n### Assistant\n\nGot it\./);
  assert.ok(!/## Round 2/.test(markdown));
});

test("round grouping ignores system/tool messages so they don't break user/assistant alternation", () => {
  const markdown = exporter.serializeMarkdown(
    {
      site: { id: "chatgpt", label: "ChatGPT" },
      title: "With system",
      url: "https://chatgpt.com/c/sys",
      warnings: [],
      messages: [
        { role: "System", markdown: "You are a helpful assistant." },
        { role: "User", markdown: "Hi" },
        { role: "Assistant", markdown: "Hello" },
        { role: "Tool", markdown: "result=42" },
        { role: "User", markdown: "Thanks" },
        { role: "Assistant", markdown: "You're welcome" },
      ],
    },
    { exportedAt: "2026-04-30T12:00:00.000Z" },
  );

  assert.match(markdown, /## Round 1\n\n### System\n\nYou are a helpful assistant\.\n\n### User\n\nHi\n\n### Assistant\n\nHello\n\n### Tool\n\nresult=42/);
  assert.match(markdown, /## Round 2\n\n### User\n\nThanks\n\n### Assistant\n\nYou're welcome/);
  assert.ok(!/## Round 3/.test(markdown));
});

test("preserves DOM-rendered code lines and extracts code block language labels", () => {
  const fixture = doc("https://chatgpt.com/c/code-lines", "Code lines", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [p([text("Show latex code.")])]),
      el("article", { "data-message-author-role": "assistant" }, [
        el("div", { class: "code-block" }, [
          el("div", { "data-testid": "code-language" }, [text("latex")]),
          el("pre", {}, [
            el("code", {}, [
              el("span", { class: "line" }, [text(String.raw`\begin{align}`)]),
              el("span", { class: "line" }, [text("a &= b + c")]),
              el("span", { class: "line" }, [text(String.raw`\end{align}`)]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-04-30T12:00:00.000Z",
  });

  assert.match(markdown, /```latex\n\\begin\{align\}\na &= b \+ c\n\\end\{align\}\n```/);
  assert.doesNotMatch(markdown, /### Assistant\n\nlatex\n\n```/);
});

test("preserves <br>-separated lines and sticky-header language for ChatGPT CodeMirror blocks", () => {
  const fixture = doc("https://chatgpt.com/c/cm-code", "CodeMirror code", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [p([text("Show latex code.")])]),
      el("article", { "data-message-author-role": "assistant" }, [
        el("pre", { class: "code-block overflow-visible! px-0!" }, [
          el("div", { class: "sticky top-0 z-2" }, [text("LaTeX")]),
          el("div", {}, [
            el("pre", { class: "cm-content" }, [
              el("code", {}, [
                el("span", {}, [text(String.raw`\begin{align}`)]),
                el("br", {}),
                el("span", {}, [text("a &= b + c")]),
                el("br", {}),
                el("span", {}, [text(String.raw`\end{align}`)]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-04-30T12:00:00.000Z",
  });

  assert.match(markdown, /```latex\n\\begin\{align\}\na &= b \+ c\n\\end\{align\}\n```/);
});

test("uses collision-safe Markdown cleanup and fences longer than code content", () => {
  const fixture = doc("https://chatgpt.com/c/fences", "Fence safety", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [p([text("Show the markers.")])]),
      el("article", { "data-message-author-role": "assistant" }, [
        p([text("Literal __CODE_BLOCK_0 stays literal.")]),
        el("pre", {}, [
          el("code", { class: "language-js" }, [
            text("const marker = \"```\";\n\n\nconsole.log(marker);"),
          ]),
        ]),
        p([text("Inline "), el("code", {}, [text("a``b")]), text(".")]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const assistant = conversation.messages.find((message) => message.role === "Assistant");
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-04-30T12:00:00.000Z",
  });

  assert.equal((assistant.markdown.match(/__CODE_BLOCK_0/g) || []).length, 1);
  assert.match(
    markdown,
    /````js\nconst marker = "```";\n\n\nconsole\.log\(marker\);\n````/,
  );
  assert.match(markdown, /Inline ```a``b```\./);
});

test("reconstructs visual soft wraps from code text line boxes when no source newline exists", () => {
  const fixture = doc("https://chatgpt.com/c/visual-wrap", "Visual wrap", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [p([text("Show a long code row.")])]),
      el("article", { "data-message-author-role": "assistant" }, [
        el("pre", {}, [el("code", { class: "language-latex" }, [el("span", {}, [text("ABCDEFGHIJklmnopqrstUVWXYZ")])])]),
      ]),
    ]),
  ]);
  installFakeVisualRange(fixture, "ABCDEFGHIJklmnopqrstUVWXYZ", [
    { start: 0, end: 10, top: 0 },
    { start: 10, end: 20, top: 18 },
    { start: 20, end: 26, top: 36 },
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-04-30T12:00:00.000Z",
  });

  assert.match(markdown, /```latex\nABCDEFGHIJ\nklmnopqrst\nUVWXYZ\n```/);
});

test("visual-wrap reconstruction is skipped on very long code blocks (cap)", () => {
  const longText = "a".repeat(5000);
  const fixture = doc("https://chatgpt.com/c/long-code", "Long code", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [p([text("show long")])]),
      el("article", { "data-message-author-role": "assistant" }, [
        el("pre", {}, [el("code", { class: "language-text" }, [el("span", {}, [text(longText)])])]),
      ]),
    ]),
  ]);

  let createRangeCalls = 0;
  fixture.createRange = () => {
    createRangeCalls += 1;
    return { setStart() {}, setEnd() {}, detach() {}, getClientRects() { return []; } };
  };

  exporter.extractConversation(fixture, { url: fixture.location.href });
  assert.equal(createRangeCalls, 0, "createRange should not be invoked when the code text exceeds the cap");
});

test("extracts a Claude conversation using Claude-specific selectors", () => {
  const fixture = doc("https://claude.ai/chat/abc", "Claude table chat", [
    el("main", {}, [
      el("div", { "data-testid": "user-message" }, [
        p([text("Solve "), el("span", { "data-latex": "x+1=3" }, [text("x+1=3")]), text(".")]),
      ]),
      el("div", { class: "font-claude-message" }, [
        p([text("The answer is "), el("span", { "data-tex": "x=2" }, [text("x=2")]), text(".")]),
        el("table", {}, [
          el("tr", {}, [el("th", {}, [text("Variable")]), el("th", {}, [text("Value")])]),
          el("tr", {}, [el("td", {}, [text("x")]), el("td", {}, [text("2")])]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-04-30T12:00:00.000Z",
  });

  assert.equal(conversation.site.id, "claude");
  assert.deepEqual(
    conversation.messages.map((message) => message.role),
    ["User", "Assistant"],
  );
  assert.match(markdown, /\$x\+1=3\$/);
  assert.match(markdown, /\$x=2\$/);
  assert.match(markdown, /\| Variable \| Value \|/);
  assert.match(markdown, /\| --- \| --- \|/);
  assert.match(markdown, /\| x \| 2 \|/);
});

test("does not duplicate Claude assistant content nested inside generic message wrappers", () => {
  const fixture = doc("https://claude.ai/chat/wrapper", "Claude wrapper chat", [
    el("main", {}, [
      el("div", { "data-testid": "user-message" }, [p([text("Question")])]),
      el("div", { "data-testid": "message" }, [
        el("div", { class: "font-claude-message" }, [p([text("Nested assistant answer")])]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });

  assert.deepEqual(
    conversation.messages.map((message) => message.role),
    ["User", "Assistant"],
  );
  assert.deepEqual(
    conversation.messages.map((message) => message.markdown),
    ["Question", "Nested assistant answer"],
  );
});

test("extracts Claude assistant messages from current turn-pair response DOM", () => {
  const fixture = doc("https://claude.ai/chat/current-dom", "Claude current chat", [
    el("main", {}, [
      el("div", { "data-test-render-count": "1" }, [
        el("div", { "data-testid": "user-message" }, [p([text("What is the derivative of "), mathTex("x^2"), text("?")])]),
        el("div", { "data-is-streaming": "false" }, [
          el("div", { class: "font-claude-response" }, [
            el("div", { class: "standard-markdown" }, [
              p([text("The derivative is "), el("span", { "data-latex": "2x" }, [text("2x")]), text(".")]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-04-30T12:00:00.000Z",
  });

  assert.deepEqual(
    conversation.messages.map((message) => message.role),
    ["User", "Assistant"],
  );
  assert.match(markdown, /What is the derivative of \$x\^2\$\?/);
  assert.match(markdown, /The derivative is \$2x\$\./);
});

test("Claude turn-pair fallback works when data-test-render-count is absent", () => {
  const fixture = doc("https://claude.ai/chat/fallback", "Claude fallback", [
    el("main", {}, [
      el("div", { "data-testid": "conversation-turn" }, [
        el("div", { "data-testid": "user-message" }, [p([text("Hi")])]),
        el("div", { class: "font-claude-response" }, [
          el("div", { class: "standard-markdown" }, [p([text("Hello back")])]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  assert.deepEqual(
    conversation.messages.map((m) => m.role),
    ["User", "Assistant"],
  );
  assert.deepEqual(
    conversation.messages.map((m) => m.markdown),
    ["Hi", "Hello back"],
  );
});

test("exports all Claude assistant text segments split by tool or thinking blocks", () => {
  const fixture = doc("https://claude.ai/chat/tools", "Claude tool chat", [
    el("main", {}, [
      el("div", { "data-test-render-count": "1" }, [
        el("div", { "data-testid": "user-message" }, [p([text("Analyze the NormFit-style contribution.")])]),
        el("div", { "data-is-streaming": "false" }, [
          el("div", { class: "font-claude-response" }, [
            el("div", { class: "standard-markdown" }, [
              p([text("Let me first look up the NormFit paper your colleague referenced.")]),
            ]),
            el("div", { "data-testid": "tool-call" }, [
              text("Evaluated preliminary math frameworks and contemplated NeurIPS-aligned theoretical contributions"),
            ]),
            el("div", { class: "standard-markdown" }, [
              p([text("Now I have a good understanding of how NormFit structures its theoretical contribution.")]),
              p([text("Let me also look at relevant mathematical frameworks.")]),
            ]),
            el("div", { "data-testid": "thinking" }, [
              text("Synthesized NormFit framework to evaluate and refine preliminary proposals"),
            ]),
            el("div", { class: "standard-markdown" }, [
              p([text("This is an excellent and strategically important question.")]),
              el("h2", {}, [text("Understanding the NormFit Pattern")]),
              el("ol", {}, [
                el("li", {}, [el("strong", {}, [text("Use a well-established mathematical framework")])]),
                el("li", {}, [el("strong", {}, [text("Apply it to a general architectural setting")])]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-04-30T12:00:00.000Z",
  });
  const assistant = conversation.messages.find((message) => message.role === "Assistant");

  assert.match(assistant.markdown, /Let me first look up the NormFit paper/);
  assert.match(assistant.markdown, /Now I have a good understanding of how NormFit structures/);
  assert.match(assistant.markdown, /This is an excellent and strategically important question/);
  assert.match(markdown, /^#### Understanding the NormFit Pattern$/m);
  assert.match(markdown, /1\. \*\*Use a well-established mathematical framework\*\*/);
  assert.doesNotMatch(markdown, /Evaluated preliminary math frameworks/);
});

test("explicitly excludes tool-call / thinking blocks anywhere they appear (not just outside .standard-markdown)", () => {
  const fixture = doc("https://claude.ai/chat/excl", "Excludes", [
    el("main", {}, [
      el("div", { "data-test-render-count": "1" }, [
        el("div", { "data-testid": "user-message" }, [p([text("Plan a trip.")])]),
        el("div", { "data-is-streaming": "false" }, [
          el("div", { class: "font-claude-response" }, [
            el("div", { class: "standard-markdown" }, [
              p([text("First, here's my plan.")]),
              el("div", { "data-testid": "thinking" }, [
                p([text("This thinking block is INLINE within standard-markdown.")]),
              ]),
              p([text("Second, here are the details.")]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const assistant = conversation.messages.find((m) => m.role === "Assistant");

  assert.match(assistant.markdown, /First, here's my plan/);
  assert.match(assistant.markdown, /Second, here are the details/);
  assert.doesNotMatch(assistant.markdown, /This thinking block is INLINE/);
});

test("keeps inline buttons/forms embedded in assistant content (not stripped as UI affordances)", () => {
  const fixture = doc("https://chatgpt.com/c/html-example", "HTML chat", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [p([text("Show me a form")])]),
      el("article", { "data-message-author-role": "assistant" }, [
        p([text("Here's an example:")]),
        el("pre", {}, [
          el("code", { class: "language-html" }, [
            text("<form>\n  <button>Click me</button>\n</form>"),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-04-30T12:00:00.000Z",
  });

  assert.match(markdown, /```html\n<form>\n  <button>Click me<\/button>\n<\/form>\n```/);
});

test("strips copy/share buttons inside known UI affordance containers but not bare buttons in content", () => {
  const fixture = doc("https://chatgpt.com/c/ui", "UI chat", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [p([text("hi")])]),
      el("article", { "data-message-author-role": "assistant" }, [
        p([text("Here is your answer.")]),
        el("div", { class: "message-actions" }, [
          el("button", { "data-testid": "copy-button" }, [text("Copy")]),
          el("button", { "data-testid": "share-button" }, [text("Share")]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const assistant = conversation.messages.find((m) => m.role === "Assistant");
  assert.match(assistant.markdown, /Here is your answer/);
  assert.doesNotMatch(assistant.markdown, /Copy/);
  assert.doesNotMatch(assistant.markdown, /Share/);
});

test("rejects unsupported pages with a clear error", () => {
  const fixture = doc("https://example.com/not-a-chat", "Example", [el("main", {}, [])]);

  assert.throws(
    () => exporter.extractConversation(fixture, { url: fixture.location.href }),
    /Unsupported page/,
  );
});

test("listConversationTurns returns stable signatures for ChatGPT messages", () => {
  const fixture = doc("https://chatgpt.com/c/turns", "Turns", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user", "data-message-id": "abc-1" }, [p([text("first")])]),
      el("article", { "data-message-author-role": "assistant", "data-message-id": "abc-2" }, [p([text("second")])]),
    ]),
  ]);

  const turns = exporter.listConversationTurns(fixture);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].role, "user");
  assert.equal(turns[1].role, "assistant");
  assert.match(turns[0].signature, /id:abc-1/);
  assert.match(turns[1].signature, /id:abc-2/);
});

test("collectVirtualizedConversation accumulates clones across virtualized scroll passes", async () => {
  const allMessages = [];
  for (let i = 1; i <= 6; i += 1) {
    allMessages.push({
      id: `m-${i}`,
      role: i % 2 === 1 ? "user" : "assistant",
      text: `Message body ${i}`,
    });
  }

  const fixture = doc("https://chatgpt.com/c/virtual", "Virtual", [el("main", {}, [])]);
  const main = fixture.querySelector("main");

  function mountedRange(scrollTop) {
    const start = Math.max(0, Math.floor(scrollTop / 200) - 1);
    const end = Math.min(allMessages.length, Math.ceil((scrollTop + 400) / 200) + 1);
    return allMessages.slice(start, end);
  }

  function remount(scrollTop) {
    while (main.firstChild) {
      main.removeChild(main.firstChild);
    }
    for (const m of mountedRange(scrollTop)) {
      const article = fixture.createElement("article");
      article.setAttribute("data-message-author-role", m.role);
      article.setAttribute("data-message-id", m.id);
      const para = fixture.createElement("p");
      para.textContent = m.text;
      article.appendChild(para);
      main.appendChild(article);
    }
  }

  let scrollTop = 0;
  const totalHeight = allMessages.length * 200;
  remount(scrollTop);
  Object.defineProperty(fixture, "scrollingElement", {
    configurable: true,
    value: {
      get scrollHeight() { return totalHeight; },
      get scrollTop() { return scrollTop; },
      set scrollTop(value) {
        scrollTop = Math.max(0, Math.min(value, totalHeight));
        remount(scrollTop);
      },
    },
  });
  const fakeWindow = {
    innerHeight: 400,
    scrollTo(_l, top) {
      scrollTop = Math.max(0, Math.min(top, totalHeight));
      remount(scrollTop);
    },
  };

  const collected = await exporter.collectVirtualizedConversation({
    document: fixture,
    window: fakeWindow,
    delayMs: 0,
    maxPasses: 40,
    stableSteps: 2,
  });

  assert.equal(collected.snapshots.length, 6, "should snapshot every virtualized message");
  const signatures = collected.snapshots.map((s) => s.signature).join(",");
  for (let i = 1; i <= 6; i += 1) {
    assert.match(signatures, new RegExp(`id:m-${i}\\b`), `missing m-${i}`);
  }

  const conversation = exporter.extractConversation(fixture, {
    url: fixture.location.href,
    snapshots: collected.snapshots,
    captureStats: collected.stats,
  });
  assert.equal(conversation.messages.length, 6);
  assert.deepEqual(
    conversation.messages.map((m) => m.role),
    ["User", "Assistant", "User", "Assistant", "User", "Assistant"],
  );
});

test("collectVirtualizedConversation scrolls the conversation container instead of the page", async () => {
  const fixture = doc("https://chatgpt.com/c/inner-scroll", "Inner scroll", [
    el("div", { id: "chat-scroll", class: "group/scroll-root not-print:overflow-y-auto" }, [
      el("main", {}, [
        el("article", { "data-message-author-role": "user", "data-message-id": "inner-1" }, [
          p([text("Inside the conversation scroller")]),
        ]),
      ]),
    ]),
  ]);
  const scroller = fixture.getElementById("chat-scroll");
  const positions = [];
  let scrollTop = 0;
  Object.defineProperties(scroller, {
    clientHeight: { configurable: true, value: 400 },
    scrollHeight: { configurable: true, value: 1000 },
    scrollTop: {
      configurable: true,
      get() { return scrollTop; },
      set(value) {
        scrollTop = Math.max(0, Math.min(Number(value) || 0, 1000));
        positions.push(scrollTop);
      },
    },
  });
  let pageScrolls = 0;
  const fakeWindow = {
    innerHeight: 800,
    getComputedStyle() { return { overflowY: "auto" }; },
    scrollTo() { pageScrolls += 1; },
  };

  const collected = await exporter.collectVirtualizedConversation({
    document: fixture,
    window: fakeWindow,
    delayMs: 0,
    maxPasses: 4,
    stableSteps: 1,
  });

  assert.equal(collected.snapshots.length, 1);
  assert.ok(positions.some((position) => position > 0), "expected the inner scroller to move");
  assert.equal(pageScrolls, 0, "the page scroller should not be used for an inner chat scroller");
});

test("collectVirtualizedConversation refreshes streaming snapshots and counts stable passes once", async () => {
  const fixture = doc("https://chatgpt.com/c/streaming", "Streaming", [
    el("main", {}, [
      el("article", { "data-message-author-role": "assistant", "data-message-id": "stream-1" }, [
        p([text("Partial answer")]),
      ]),
    ]),
  ]);
  const paragraph = fixture.querySelector("p");
  const scroller = { scrollHeight: 100, clientHeight: 400, scrollTop: 0 };
  Object.defineProperty(fixture, "scrollingElement", { configurable: true, value: scroller });
  const fakeWindow = {
    innerHeight: 400,
    scrollTo(_left, top) {
      scroller.scrollTop = top;
      if (top > 0) {
        paragraph.textContent = "Complete answer";
      }
    },
  };

  const collected = await exporter.collectVirtualizedConversation({
    document: fixture,
    window: fakeWindow,
    delayMs: 0,
    maxPasses: 6,
    stableSteps: 2,
  });

  assert.equal(collected.snapshots.length, 1);
  assert.match(collected.snapshots[0].clone.textContent, /Complete answer/);
  assert.equal(collected.stats.passes, 3, "one changed pass plus two genuinely stable passes");
});

test("virtualized snapshots preserve visual code line reconstruction before detaching", async () => {
  const visualText = "ABCDEFGHIJklmnopqrstUVWXYZ";
  const fixture = doc("https://chatgpt.com/c/virtual-wrap", "Virtual wrap", [
    el("main", {}, [
      el("article", { "data-message-author-role": "assistant", "data-message-id": "wrap-1" }, [
        el("pre", {}, [el("code", { class: "language-text" }, [text(visualText)])]),
      ]),
    ]),
  ]);
  installFakeVisualRange(fixture, visualText, [
    { start: 0, end: 10, top: 0 },
    { start: 10, end: 20, top: 18 },
    { start: 20, end: 26, top: 36 },
  ]);
  const scroller = { scrollHeight: 100, clientHeight: 400, scrollTop: 0 };
  Object.defineProperty(fixture, "scrollingElement", { configurable: true, value: scroller });
  const fakeWindow = {
    innerHeight: 400,
    scrollTo(_left, top) { scroller.scrollTop = top; },
  };

  const collected = await exporter.collectVirtualizedConversation({
    document: fixture,
    window: fakeWindow,
    delayMs: 0,
    maxPasses: 2,
    stableSteps: 1,
  });
  const conversation = exporter.extractConversation(fixture, {
    url: fixture.location.href,
    snapshots: collected.snapshots,
  });

  assert.match(conversation.messages[0].markdown, /ABCDEFGHIJ\nklmnopqrst\nUVWXYZ/);
});

test("collectVirtualizedConversation reports incremental progress via onProgress", async () => {
  const fixture = doc("https://chatgpt.com/c/progress", "Progress", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user", "data-message-id": "p-1" }, [p([text("a")])]),
      el("article", { "data-message-author-role": "assistant", "data-message-id": "p-2" }, [p([text("b")])]),
    ]),
  ]);
  const fakeWindow = {
    innerHeight: 400,
    scrollTo() {},
  };
  Object.defineProperty(fixture, "scrollingElement", {
    configurable: true,
    value: { scrollHeight: 100, scrollTop: 0 },
  });

  const events = [];
  await exporter.collectVirtualizedConversation({
    document: fixture,
    window: fakeWindow,
    delayMs: 0,
    maxPasses: 3,
    stableSteps: 1,
    onProgress: (info) => events.push(info),
  });

  assert.ok(events.length > 0, "expected at least one progress event");
  const last = events[events.length - 1];
  assert.equal(typeof last.snapshotCount, "number");
  assert.equal(typeof last.passes, "number");
});

test("filename keeps Unicode (CJK) characters while stripping OS-unsafe chars", () => {
  const filename = exporter.createFilename("メモ：日本語の会話 / 重要", "claude", new Date("2026-05-18T10:00:00Z"));
  assert.match(filename, /^claude-/, "siteId prefix");
  assert.match(filename, /メモ/, "kept Japanese characters");
  assert.match(filename, /日本語の会話/, "kept full Japanese phrase");
  assert.doesNotMatch(filename, /[/\\:*?"<>|]/, "stripped path-unsafe characters");
  assert.match(filename, /20260518T100000Z\.md$/);
});

test("filename falls back to 'conversation' when sanitized title is empty", () => {
  const filename = exporter.createFilename("///***", "chatgpt", new Date("2026-05-18T10:00:00Z"));
  assert.match(filename, /^chatgpt-conversation-/);
});

test("filename template tokens {site} {title} {timestamp} expand and .md is appended", () => {
  const filename = exporter.createFilename(
    "hello",
    "claude",
    new Date("2026-05-18T10:00:00Z"),
    "{title}_{timestamp}",
  );
  assert.equal(filename, "hello_20260518T100000Z.md");
});

test("filename template strips OS-unsafe characters from expanded path", () => {
  const filename = exporter.createFilename(
    "danger",
    "chatgpt",
    new Date("2026-05-18T10:00:00Z"),
    "exports/{site}|{title}*{timestamp}.md",
  );
  assert.doesNotMatch(filename, /[<>:"|?*]/);
  assert.match(filename, /\.md$/);
});

test("filename template removes dot and dot-dot path segments", () => {
  const filename = exporter.createFilename(
    "safe title",
    "chatgpt",
    new Date("2026-05-18T10:00:00Z"),
    "../exports/../../{title}",
  );

  assert.equal(filename, "exports/safe-title.md");
  assert.ok(filename.split("/").every((segment) => segment !== "." && segment !== ".."));
});

test("includeThinking option preserves inline thinking blocks in the export", () => {
  const fixture = doc("https://claude.ai/chat/thinking-on", "Thinking on", [
    el("main", {}, [
      el("div", { "data-test-render-count": "1" }, [
        el("div", { "data-testid": "user-message" }, [p([text("Plan")])]),
        el("div", { "data-is-streaming": "false" }, [
          el("div", { class: "font-claude-response" }, [
            el("div", { class: "standard-markdown" }, [
              p([text("Sure.")]),
              el("div", { "data-testid": "thinking" }, [p([text("Pondering options...")])]),
              p([text("Done.")]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, {
    url: fixture.location.href,
    includeThinking: true,
  });
  const assistant = conversation.messages.find((m) => m.role === "Assistant");
  assert.match(assistant.markdown, /Pondering options/);
});

test("includeThinking preserves Claude thinking and tool siblings between Markdown segments", () => {
  const fixture = doc("https://claude.ai/chat/thinking-siblings", "Thinking siblings", [
    el("main", {}, [
      el("div", { "data-test-render-count": "1" }, [
        el("div", { "data-testid": "user-message" }, [p([text("Investigate")])]),
        el("div", { "data-is-streaming": "false" }, [
          el("div", { class: "font-claude-response" }, [
            el("div", { class: "standard-markdown" }, [p([text("Before thinking.")])]),
            el("div", { "data-testid": "thinking" }, [p([text("Reasoning sibling.")])]),
            el("div", { "data-testid": "tool-call" }, [p([text("Tool sibling.")])]),
            el("div", { class: "standard-markdown" }, [p([text("After thinking.")])]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, {
    url: fixture.location.href,
    includeThinking: true,
  });
  const assistant = conversation.messages.find((message) => message.role === "Assistant");

  assert.match(assistant.markdown, /Before thinking/);
  assert.match(assistant.markdown, /Reasoning sibling/);
  assert.match(assistant.markdown, /Tool sibling/);
  assert.match(assistant.markdown, /After thinking/);
  assert.ok(assistant.markdown.indexOf("Before") < assistant.markdown.indexOf("Reasoning"));
  assert.ok(assistant.markdown.indexOf("Reasoning") < assistant.markdown.indexOf("After"));
});

test("missing role inference is reported as a warning and not silently coin-flipped", () => {
  const fixture = doc("https://chatgpt.com/c/no-role", "No role", [
    el("main", {}, [
      el("article", { "data-testid": "conversation-turn-1" }, [p([text("first")])]),
      el("article", { "data-testid": "conversation-turn-2" }, [p([text("second")])]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  assert.equal(conversation.messages.length, 2);
  assert.ok(
    conversation.warnings.some((w) => /no detectable role/i.test(w)),
    "expected a warning about missing role detection",
  );
});

test("renders <img> elements as Markdown images", () => {
  const fixture = doc("https://chatgpt.com/c/img", "Image chat", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [p([text("Look at this:")])]),
      el("article", { "data-message-author-role": "assistant" }, [
        p([text("Here is a diagram:")]),
        el("img", { src: "https://example.com/diagram.png", alt: "Architecture diagram" }),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-04-30T12:00:00.000Z",
  });
  assert.match(markdown, /!\[Architecture diagram\]\(https:\/\/example\.com\/diagram\.png\)/);
});

test("title cleanup strips ChatGPT/Claude suffixes with common dash variants", () => {
  const fixture = doc("https://chatgpt.com/c/title", "Cool topic – ChatGPT", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [p([text("Hi")])]),
      el("article", { "data-message-author-role": "assistant" }, [p([text("Hello")])]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  assert.equal(conversation.title, "Cool topic");
});

test("title cleanup also strips ' - Claude AI' suffix variants", () => {
  const fixture = doc("https://claude.ai/chat/x", "Some topic - Claude AI", [
    el("main", {}, [
      el("div", { "data-testid": "user-message" }, [p([text("Hi")])]),
      el("div", { class: "font-claude-message" }, [p([text("Hello")])]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  assert.equal(conversation.title, "Some topic");
});

// -------- jsdom integration test --------

const sampleHtmlPath = path.join(__dirname, "fixtures", "chatgpt-sample.html");
const sampleExists = fs.existsSync(sampleHtmlPath);

test("integration: extracts real ChatGPT sample HTML via jsdom", { skip: !sampleExists }, () => {
  const html = fs.readFileSync(sampleHtmlPath, "utf8");
  const dom = new JSDOM(html, { url: "https://chatgpt.com/c/sample-conversation" });
  const document = dom.window.document;

  const conversation = exporter.extractConversation(document, {
    title: document.title,
    url: "https://chatgpt.com/c/sample-conversation",
  });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-05-18T00:00:00.000Z",
  });

  assert.ok(conversation.site && conversation.site.id === "chatgpt");
  assert.ok(conversation.messages.length >= 2, `expected >=2 messages, got ${conversation.messages.length}`);
  const roles = conversation.messages.map((m) => m.role);
  assert.ok(roles.includes("User"), "expected at least one User message");
  assert.ok(roles.includes("Assistant"), "expected at least one Assistant message");
  assert.match(markdown, /^# /m, "markdown should have a title heading");
  assert.match(markdown, /## Round 1/);
  assert.match(markdown, /### User/);
  assert.match(markdown, /### Assistant/);
  assert.ok(markdown.length > 500, `markdown should not be trivially short, got ${markdown.length} chars`);

  dom.window.close();
});

// Optional local-only fixture: drop a saved claude.ai transcript here to exercise the
// extractor against real Claude DOM. The `_examples/` directory is git-ignored, so this
// test skips automatically when the file is absent (e.g. on a fresh clone or in CI).
const claudeSamplePath = path.join(__dirname, "..", "_examples", "claude", "claude-sample.html");
const claudeSampleExists = fs.existsSync(claudeSamplePath);

test("integration: extracts real Claude sample HTML with correctly nested headings", { skip: !claudeSampleExists }, () => {
  const html = fs.readFileSync(claudeSamplePath, "utf8");
  const dom = new JSDOM(html, { url: "https://claude.ai/chat/sample-conversation" });
  const document = dom.window.document;

  const conversation = exporter.extractConversation(document, {
    title: document.title,
    url: "https://claude.ai/chat/sample-conversation",
  });
  const markdown = exporter.serializeMarkdown(conversation, {
    exportedAt: "2026-05-18T00:00:00.000Z",
  });

  assert.ok(conversation.site && conversation.site.id === "claude");
  assert.ok(conversation.messages.length >= 2, `expected >=2 messages, got ${conversation.messages.length}`);
  const roles = conversation.messages.map((m) => m.role);
  assert.ok(roles.includes("User"), "expected at least one User message");
  assert.ok(roles.includes("Assistant"), "expected at least one Assistant message");
  assert.match(markdown, /## Round 1/);
  assert.match(markdown, /### Assistant/);

  // This real response uses section headings. Every content heading must be nested
  // beneath the level-3 turn heading (>= level 4) and carry no leading whitespace.
  const contentHeadings = markdown
    .split("\n")
    .filter((line) => /^#{1,6}[ \t]/.test(line) && !/^#{1,3}[ \t]/.test(line));
  assert.ok(contentHeadings.length > 0, "expected the real Claude response to contain content headings");
  for (const line of markdown.split("\n")) {
    assert.doesNotMatch(line, /^[ \t]+#{1,6}[ \t]/, `heading kept leading whitespace: ${JSON.stringify(line)}`);
  }

  dom.window.close();
});

test("collectVirtualizedConversation flags stats.truncated only when the pass cap stops the scan", async () => {
  const makeFixture = (scrollHeight) => {
    const fixture = doc("https://chatgpt.com/c/truncation", "Truncation", [
      el("main", {}, [
        el("article", { "data-message-author-role": "user", "data-message-id": "t-1" }, [p([text("hi")])]),
      ]),
    ]);
    const scroller = { scrollHeight, clientHeight: 400, scrollTop: 0 };
    Object.defineProperty(fixture, "scrollingElement", { configurable: true, value: scroller });
    const fakeWindow = {
      innerHeight: 400,
      scrollTo(_left, top) { scroller.scrollTop = top; },
    };
    return { fixture, fakeWindow };
  };

  // Bottom is unreachable within two passes: 2 * 0.85 * 400 = 680 < 100000 - 400.
  const capped = makeFixture(100000);
  const truncatedRun = await exporter.collectVirtualizedConversation({
    document: capped.fixture,
    window: capped.fakeWindow,
    delayMs: 0,
    maxPasses: 2,
    stableSteps: 2,
  });
  assert.equal(truncatedRun.stats.truncated, true);

  // Same conversation with a reachable bottom completes and is not truncated.
  const reachable = makeFixture(1000);
  const completeRun = await exporter.collectVirtualizedConversation({
    document: reachable.fixture,
    window: reachable.fakeWindow,
    delayMs: 0,
    maxPasses: 10,
    stableSteps: 2,
  });
  assert.equal(completeRun.stats.truncated, false);
});

test("extractConversation warns when capture was truncated by the scroll pass cap", () => {
  const fixture = doc("https://chatgpt.com/c/long", "Long", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user" }, [p([text("hi")])]),
    ]),
  ]);
  const conversation = exporter.extractConversation(fixture, {
    url: fixture.location.href,
    captureStats: { passes: 80, snapshotCount: 1, truncated: true },
  });
  assert.ok(
    conversation.warnings.some((warning) => /may be incomplete/.test(warning)),
    `expected a truncation warning, got: ${JSON.stringify(conversation.warnings)}`,
  );
});

test("collectVirtualizedConversation restores the scroll position when capture fails", async () => {
  const fixture = doc("https://chatgpt.com/c/failing", "Failing", [
    el("main", {}, [
      el("article", { "data-message-author-role": "user", "data-message-id": "f-1" }, [p([text("hi")])]),
    ]),
  ]);
  const scroller = { scrollHeight: 100000, clientHeight: 400, scrollTop: 42 };
  Object.defineProperty(fixture, "scrollingElement", { configurable: true, value: scroller });
  let scrollCalls = 0;
  const fakeWindow = {
    innerHeight: 400,
    scrollTo(_left, top) {
      scrollCalls += 1;
      if (scrollCalls === 2) {
        throw new Error("scroll exploded mid-scan");
      }
      scroller.scrollTop = top;
    },
  };

  await assert.rejects(
    exporter.collectVirtualizedConversation({
      document: fixture,
      window: fakeWindow,
      delayMs: 0,
      maxPasses: 5,
      stableSteps: 2,
      restorePosition: true,
    }),
    /scroll exploded mid-scan/,
  );
  assert.equal(scroller.scrollTop, 42, "scroll position should be restored after a mid-scan failure");
});

// --- helpers ---

function installFakeVisualRange(document, targetText, lineMap) {
  const findTextNode = (node) => {
    if (node.nodeType === 3 && node.nodeValue === targetText) return node;
    for (const child of node.childNodes || []) {
      const found = findTextNode(child);
      if (found) return found;
    }
    return null;
  };
  const textNode = findTextNode(document);
  if (!textNode) {
    throw new Error("installFakeVisualRange: target text node not found");
  }
  document.createRange = () => {
    let startNode = null;
    let startOffset = 0;
    return {
      setStart(node, offset) {
        startNode = node;
        startOffset = offset;
      },
      setEnd() {},
      detach() {},
      getClientRects() {
        if (startNode !== textNode) {
          return [];
        }
        const line = lineMap.find((item) => startOffset >= item.start && startOffset < item.end);
        return line ? [{ top: line.top, height: 12, width: 8 }] : [];
      },
    };
  };
}
