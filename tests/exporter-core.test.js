const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const exporter = require("../src/exporter-core.js");
const { doc, el, text, p, mathTex, JSDOM } = require("./dom-helpers.js");

test("detectSite supports ChatGPT, legacy ChatGPT, Claude, Kimi, DeepSeek, Gemini, and rejects unsupported pages", () => {
  assert.equal(exporter.detectSite("https://chatgpt.com/c/abc").id, "chatgpt");
  assert.equal(exporter.detectSite("https://chat.openai.com/c/abc").id, "chatgpt");
  assert.equal(exporter.detectSite("https://claude.ai/chat/abc").id, "claude");
  assert.equal(exporter.detectSite("https://www.kimi.com/chat/abc").id, "kimi");
  assert.equal(exporter.detectSite("https://kimi.com/chat/abc").id, "kimi");
  // Kimi's global site (kimi.ai) and its older China domain.
  assert.equal(exporter.detectSite("https://www.kimi.ai/chat/abc").id, "kimi");
  assert.equal(exporter.detectSite("https://kimi.ai/chat/abc").id, "kimi");
  assert.equal(exporter.detectSite("https://kimi.moonshot.cn/chat/abc").id, "kimi");
  assert.equal(exporter.detectSite("https://notkimi.ai/chat/abc"), null);
  assert.equal(exporter.detectSite("https://chat.deepseek.com/a/chat/s/abc").id, "deepseek");
  assert.equal(exporter.detectSite("https://gemini.google.com/app/97ee0634676d517e").id, "gemini");
  assert.equal(exporter.detectSite("https://gemini.google.com/u/1/app/97ee0634676d517e").id, "gemini");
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

  // The literal text survives (escaped so its underscores cannot form emphasis)
  // and is never mistaken for an internal code placeholder.
  assert.equal((assistant.markdown.match(/\\_\\_CODE_BLOCK_0/g) || []).length, 1);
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

// -------- Kimi / DeepSeek / Gemini --------

test("extracts a Kimi conversation with paragraphs, fenced code, and thinking stripped by default", () => {
  const fixture = doc("https://www.kimi.com/chat/abc", "Orbit Notes Design Doc - Kimi", [
    el("div", { class: "chat-content-list" }, [
      el("div", { class: "chat-content-item chat-content-item-user", "data-archer-id": "k-1" }, [
        el("div", { class: "user-content" }, [
          el("div", { class: "paragraph" }, [text("Draft a design doc.")]),
        ]),
      ]),
      el("div", { class: "chat-content-item chat-content-item-assistant", "data-archer-id": "k-2" }, [
        el("div", { class: "segment segment-assistant" }, [
          el("div", { class: "segment-content-box" }, [
            el("div", { class: "toolcall-container thinking-container" }, [
              el("div", { class: "toolcall-content" }, [
                el("div", { class: "markdown-container toolcall-content-text" }, [
                  el("div", { class: "markdown" }, [
                    el("div", { class: "paragraph" }, [text("Secret reasoning")]),
                  ]),
                ]),
              ]),
            ]),
            el("div", { class: "markdown-container" }, [
              el("div", { class: "markdown" }, [
                el("h2", {}, [text("Overview")]),
                el("div", { class: "paragraph" }, [text("First paragraph.")]),
                el("div", { class: "paragraph" }, [text("Second paragraph.")]),
                el("div", { class: "segment-code" }, [
                  el("div", { class: "sticky-release" }, [
                    el("div", { class: "segment-code-header" }, [text("python 复制")]),
                  ]),
                  el("div", { class: "syntax-highlighter segment-code-content" }, [
                    el("pre", { class: "language-python" }, [
                      el("code", { class: "language-python" }, [text("print('hi')\nprint('bye')")]),
                    ]),
                  ]),
                ]),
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

  assert.equal(conversation.site.id, "kimi");
  assert.equal(conversation.title, "Orbit Notes Design Doc");
  assert.deepEqual(
    conversation.messages.map((message) => message.role),
    ["User", "Assistant"],
  );
  assert.match(markdown, /#### Overview/);
  // div.paragraph elements must render as separate blocks, not one merged line.
  assert.match(markdown, /First paragraph\.\n\nSecond paragraph\./);
  assert.match(markdown, /```python\nprint\('hi'\)\nprint\('bye'\)\n```/);
  assert.doesNotMatch(markdown, /Secret reasoning/);
  assert.doesNotMatch(markdown, /复制/);
});

test("Kimi includeThinking keeps the thinking block markdown", () => {
  const fixture = doc("https://www.kimi.com/chat/think", "Thinking - Kimi", [
    el("div", { class: "chat-content-list" }, [
      el("div", { class: "chat-content-item chat-content-item-assistant", "data-archer-id": "k-1" }, [
        el("div", { class: "segment-content-box" }, [
          el("div", { class: "toolcall-container thinking-container" }, [
            el("div", { class: "toolcall-content" }, [
              el("div", { class: "markdown-container toolcall-content-text" }, [
                el("div", { class: "markdown" }, [
                  el("div", { class: "paragraph" }, [text("Secret reasoning")]),
                ]),
              ]),
            ]),
          ]),
          el("div", { class: "markdown-container" }, [
            el("div", { class: "markdown" }, [
              el("div", { class: "paragraph" }, [text("The answer.")]),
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

  assert.match(conversation.messages[0].markdown, /Secret reasoning/);
  assert.match(conversation.messages[0].markdown, /The answer\./);
});

test("Kimi math without an embedded TeX source falls back to flattened text with a warning", () => {
  const fixture = doc("https://www.kimi.com/chat/math", "Math - Kimi", [
    el("div", { class: "chat-content-list" }, [
      el("div", { class: "chat-content-item chat-content-item-assistant", "data-archer-id": "k-1" }, [
        el("div", { class: "segment-content-box" }, [
          el("div", { class: "markdown-container" }, [
            el("div", { class: "markdown" }, [
              el("div", { class: "paragraph" }, [
                text("Inline: "),
                el("span", { class: "katex-wrapper" }, [
                  el("span", { class: "katex" }, [text("x+1=3")]),
                ]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });

  assert.match(conversation.messages[0].markdown, /x\+1=3/);
  assert.ok(conversation.warnings.some((warning) => warning.includes("without an embedded TeX source")));
});

test("listConversationTurns uses data-archer-id signatures for Kimi messages", () => {
  const fixture = doc("https://www.kimi.com/chat/turns", "Turns - Kimi", [
    el("div", { class: "chat-content-list" }, [
      el("div", { class: "chat-content-item chat-content-item-user", "data-archer-id": "k-1" }, [
        el("div", { class: "user-content" }, [text("first")]),
      ]),
      el("div", { class: "chat-content-item chat-content-item-assistant", "data-archer-id": "k-2" }, [
        el("div", { class: "segment-content-box" }, [text("second")]),
      ]),
    ]),
  ]);

  const turns = exporter.listConversationTurns(fixture);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].role, "user");
  assert.equal(turns[1].role, "assistant");
  assert.match(turns[0].signature, /kimi:id:k-1/);
  assert.match(turns[1].signature, /kimi:id:k-2/);
});

test("extracts a DeepSeek conversation with thinking stripped by default", () => {
  const fixture = doc("https://chat.deepseek.com/a/chat/s/abc", "Orbit Notes技术设计文档生成 - DeepSeek", [
    el("div", { class: "ds-virtual-list-items" }, [
      el("div", { "data-virtual-list-item-key": "0" }, [
        el("div", { class: "ds-message d29f3d7d" }, [
          el("div", { class: "fbb737a4" }, [text("Write a haiku about code.")]),
        ]),
      ]),
      el("div", { "data-virtual-list-item-key": "1" }, [
        el("div", { class: "ds-message" }, [
          el("div", { class: "ds-think-content" }, [
            el("div", { class: "ds-markdown" }, [p([text("Thinking about haikus")])]),
          ]),
          el("div", { class: "ds-markdown ds-assistant-message-main-content" }, [
            p([text("Code flows like water.")]),
            el("div", { class: "ds-scroll-area" }, [
              el("table", {}, [
                el("tr", {}, [el("th", {}, [text("Line")]), el("th", {}, [text("Syllables")])]),
                el("tr", {}, [el("td", {}, [text("one")]), el("td", {}, [text("5")])]),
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

  assert.equal(conversation.site.id, "deepseek");
  assert.equal(conversation.title, "Orbit Notes技术设计文档生成");
  assert.deepEqual(
    conversation.messages.map((message) => message.role),
    ["User", "Assistant"],
  );
  assert.match(markdown, /Write a haiku about code\./);
  assert.match(markdown, /Code flows like water\./);
  assert.match(markdown, /\| Line \| Syllables \|/);
  assert.doesNotMatch(markdown, /Thinking about haikus/);
});

test("DeepSeek includeThinking keeps the reasoning markdown and turn signatures use virtual-list keys", () => {
  const fixture = doc("https://chat.deepseek.com/a/chat/s/think", "Thinking - DeepSeek", [
    el("div", { class: "ds-virtual-list-items" }, [
      el("div", { "data-virtual-list-item-key": "3" }, [
        el("div", { class: "ds-message" }, [
          el("div", { class: "ds-think-content" }, [
            el("div", { class: "ds-markdown" }, [p([text("Reasoning here")])]),
          ]),
          el("div", { class: "ds-markdown ds-assistant-message-main-content" }, [
            p([text("The answer.")]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const turns = exporter.listConversationTurns(fixture);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].role, "assistant");
  assert.match(turns[0].signature, /deepseek:key:3/);

  const conversation = exporter.extractConversation(fixture, {
    url: fixture.location.href,
    includeThinking: true,
  });
  assert.match(conversation.messages[0].markdown, /Reasoning here/);
  assert.match(conversation.messages[0].markdown, /The answer\./);
});

test("extracts a Gemini conversation with data-math and code-block handling", () => {
  const fixture = doc("https://gemini.google.com/app/97ee0634676d517e", "Generating Fictional Technical Document - Google Gemini", [
    el("div", { "data-test-id": "chat-history-container" }, [
      el("div", { class: "conversation-container", id: "turn1" }, [
        el("user-query", {}, [
          el("div", { class: "query-text" }, [
            p([text("Line one")]),
            p([text("Line two")]),
          ]),
        ]),
        el("model-response", {}, [
          el("message-content", {}, [
            el("div", { class: "markdown" }, [
              el("h2", {}, [text("Result")]),
              p([
                text("Inline: "),
                el("span", { class: "math-inline", "data-math": "x_k=[p_x,p_y]" }, [text("rendered")]),
                text("."),
              ]),
              el("code-block", {}, [
                el("div", { class: "code-block-decoration" }, [text("JavaScript Copy code Download code")]),
                el("code", { "data-test-id": "code-content" }, [text("const a = 1;\nconsole.log(a);")]),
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

  assert.equal(conversation.site.id, "gemini");
  assert.equal(conversation.title, "Generating Fictional Technical Document");
  assert.deepEqual(
    conversation.messages.map((message) => message.role),
    ["User", "Assistant"],
  );
  assert.match(markdown, /Line one\n\nLine two/);
  assert.match(markdown, /#### Result/);
  assert.match(markdown, /\$x_k=\[p_x,p_y\]\$/);
  assert.match(markdown, /```javascript\nconst a = 1;\nconsole\.log\(a\);\n```/);
  assert.doesNotMatch(markdown, /Copy code/);
});

test("Gemini turn pairs carry stable id signatures and split correctly from snapshots", () => {
  const fixture = doc("https://gemini.google.com/app/97ee0634676d517e", "Snap - Google Gemini", [
    el("div", { "data-test-id": "chat-history-container" }, [
      el("div", { class: "conversation-container", id: "turn1" }, [
        el("user-query", {}, [
          el("div", { class: "query-text" }, [p([text("Question from snapshot")])]),
        ]),
        el("model-response", {}, [
          el("message-content", {}, [
            el("div", { class: "markdown" }, [p([text("Answer from snapshot")])]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const turns = exporter.listConversationTurns(fixture);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].role, "turn-pair");
  assert.match(turns[0].signature, /pair:id:turn1/);

  // The content script always exports via scroll snapshots; cloned turn-pair nodes
  // must split back into user/assistant messages exactly like the live path.
  const snapshots = turns.map((turn) => ({ role: turn.role, clone: turn.node.cloneNode(true) }));
  const conversation = exporter.extractConversation(fixture, {
    url: fixture.location.href,
    snapshots,
  });

  assert.deepEqual(
    conversation.messages.map((message) => message.role),
    ["User", "Assistant"],
  );
  assert.deepEqual(
    conversation.messages.map((message) => message.markdown),
    ["Question from snapshot", "Answer from snapshot"],
  );
});

test("Kimi reasoning-only assistant turn exports no thinking when includeThinking is off", () => {
  const makeFixture = () => doc("https://www.kimi.com/chat/reasoning-only", "Reasoning - Kimi", [
    el("div", { class: "chat-content-list" }, [
      el("div", { class: "chat-content-item chat-content-item-user", "data-archer-id": "k-1" }, [
        el("div", { class: "user-content" }, [el("div", { class: "paragraph" }, [text("Solve the puzzle.")])]),
      ]),
      // Streaming state: only the thinking block exists, no answer markdown yet.
      el("div", { class: "chat-content-item chat-content-item-assistant", "data-archer-id": "k-2" }, [
        el("div", { class: "segment segment-assistant" }, [
          el("div", { class: "segment-content-box" }, [
            el("div", { class: "container-block" }, [
              el("div", { class: "block-item" }, [
                el("div", { class: "toolcall-container thinking-container block-container" }, [
                  el("div", { class: "toolcall-content" }, [
                    el("div", { class: "markdown-container toolcall-content-text" }, [
                      el("div", { class: "markdown" }, [
                        el("div", { class: "paragraph" }, [text("Secret streaming reasoning")]),
                      ]),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  // The whole-box fallback must not leak chain-of-thought when thinking is off.
  const offConversation = exporter.extractConversation(makeFixture(), { url: "https://www.kimi.com/chat/reasoning-only" });
  const offMarkdown = exporter.serializeMarkdown(offConversation, { exportedAt: "2026-04-30T12:00:00.000Z" });
  assert.doesNotMatch(offMarkdown, /Secret streaming reasoning/);
  assert.deepEqual(offConversation.messages.map((m) => m.role), ["User"]);

  // The same node still exports its reasoning when the option is on.
  const onConversation = exporter.extractConversation(makeFixture(), {
    url: "https://www.kimi.com/chat/reasoning-only",
    includeThinking: true,
  });
  assert.deepEqual(onConversation.messages.map((m) => m.role), ["User", "Assistant"]);
  assert.match(onConversation.messages[1].markdown, /Secret streaming reasoning/);
});

test("DeepSeek reasoning-only turn is classified assistant and hides thinking by default", () => {
  const makeFixture = () => doc("https://chat.deepseek.com/a/chat/s/reasoning", "Reasoning - DeepSeek", [
    el("div", { class: "ds-virtual-list-items" }, [
      el("div", { "data-virtual-list-item-key": "0" }, [
        el("div", { class: "ds-message" }, [
          el("div", { class: "fbb737a4" }, [text("Prove the lemma.")]),
        ]),
      ]),
      // Streaming state: no .ds-assistant-message-main-content yet, only reasoning.
      el("div", { "data-virtual-list-item-key": "1" }, [
        el("div", { class: "ds-message" }, [
          el("div", { class: "ds-think-content" }, [
            el("div", { class: "ds-markdown" }, [p([text("Secret streaming reasoning")])]),
          ]),
        ]),
      ]),
    ]),
  ]);

  // .ds-think-content only ever appears on assistant turns — without an answer
  // marker the node must still not surface as a User message.
  const turns = exporter.listConversationTurns(makeFixture());
  assert.deepEqual(turns.map((t) => t.role), ["user", "assistant"]);
  assert.match(turns[1].signature, /deepseek:key:1/);

  const offConversation = exporter.extractConversation(makeFixture(), { url: "https://chat.deepseek.com/a/chat/s/reasoning" });
  const offMarkdown = exporter.serializeMarkdown(offConversation, { exportedAt: "2026-04-30T12:00:00.000Z" });
  assert.deepEqual(offConversation.messages.map((m) => m.role), ["User"]);
  assert.doesNotMatch(offMarkdown, /Secret streaming reasoning/);

  const onConversation = exporter.extractConversation(makeFixture(), {
    url: "https://chat.deepseek.com/a/chat/s/reasoning",
    includeThinking: true,
  });
  assert.deepEqual(onConversation.messages.map((m) => m.role), ["User", "Assistant"]);
  assert.match(onConversation.messages[1].markdown, /Secret streaming reasoning/);
});

test("snapshot fingerprint detects late data-math hydration without text changes", async () => {
  const fixture = doc("https://gemini.google.com/app/math-hydration", "Math - Google Gemini", [
    el("div", { "data-test-id": "chat-history-container" }, [
      el("div", { class: "conversation-container", id: "turn1" }, [
        el("user-query", {}, [el("div", { class: "query-text" }, [p([text("What is x?")])])]),
        el("model-response", {}, [
          el("message-content", {}, [
            el("div", { class: "markdown" }, [
              p([text("It is "), el("span", { class: "math-inline" }, [text("x+1")]), text(".")]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const mathSpan = fixture.querySelector(".math-inline");
  let scrollCalls = 0;
  Object.defineProperty(fixture, "scrollingElement", {
    configurable: true,
    value: {
      get scrollHeight() { return 400; },
      get scrollTop() { return 0; },
      set scrollTop(_value) {},
    },
  });
  const fakeWindow = {
    innerHeight: 800,
    scrollTo() {
      scrollCalls += 1;
      // Gemini hydrates data-math after first paint: the attribute appears between
      // capture passes while the rendered text stays identical. A text-only
      // fingerprint would keep the stale clone and lose the TeX source.
      if (scrollCalls === 2) {
        mathSpan.setAttribute("data-math", "x+1");
      }
    },
  };

  const collected = await exporter.collectVirtualizedConversation({
    document: fixture,
    window: fakeWindow,
    delayMs: 0,
    maxPasses: 10,
    stableSteps: 2,
  });

  assert.equal(collected.snapshots.length, 1);
  const conversation = exporter.extractConversation(fixture, {
    url: fixture.location.href,
    snapshots: collected.snapshots,
  });
  assert.deepEqual(conversation.messages.map((m) => m.role), ["User", "Assistant"]);
  assert.match(conversation.messages[1].markdown, /\$x\+1\$/);
  assert.ok(
    !conversation.warnings.some((w) => w.includes("without an embedded TeX source")),
    "hydrated math should not warn about a missing TeX source",
  );
});

test("Gemini generated-file cards export a filename placeholder without the download button", () => {
  const fixture = doc("https://gemini.google.com/app/files", "Files - Google Gemini", [
    el("div", { "data-test-id": "chat-history-container" }, [
      el("div", { class: "conversation-container", id: "turn1" }, [
        el("user-query", {}, [el("div", { class: "query-text" }, [p([text("Make a report.")])])]),
        el("model-response", {}, [
          el("message-content", {}, [
            el("div", { class: "markdown" }, [
              p([text("I created the report.")]),
              el("generated-file", {}, [
                el("div", { class: "chip-lr clickable" }, [
                  el("img", { class: "file-icon-lr", src: "icon.png", alt: "CSV icon" }),
                  el("div", { "data-test-id": "file-name", class: "file-name-lr", title: "report.csv" }, [text("report")]),
                  el("div", { class: "file-type-lr" }, [text("CSV")]),
                  el("button", { "data-test-id": "open-button", class: "open-button" }, [text("Open")]),
                ]),
              ]),
              // Fallback shape: no title attribute — name text plus bare file type.
              el("generated-file", {}, [
                el("div", { class: "chip-lr clickable" }, [
                  el("div", { "data-test-id": "file-name", class: "file-name-lr" }, [text("chart")]),
                  el("div", { class: "file-type-lr" }, [text("PNG")]),
                  el("button", { "data-test-id": "open-button", class: "open-button" }, [text("Download")]),
                ]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = conversation.messages.map((m) => m.markdown).join("\n");
  assert.match(markdown, /\[Generated file: report\.csv\]/);
  assert.match(markdown, /\[Generated file: chart\.png\]/);
  assert.doesNotMatch(markdown, /Open|Download/);
  assert.doesNotMatch(markdown, /CSV icon/);
});

test("Gemini code-execution output drops the internal code_stdout marker line", () => {
  const fixture = doc("https://gemini.google.com/app/exec", "Exec - Google Gemini", [
    el("div", { "data-test-id": "chat-history-container" }, [
      el("div", { class: "conversation-container", id: "turn1" }, [
        el("user-query", {}, [el("div", { class: "query-text" }, [p([text("Run it.")])])]),
        el("model-response", {}, [
          el("message-content", {}, [
            el("div", { class: "markdown" }, [
              el("code-block", {}, [
                el("div", { class: "formatted-code-block-internal-container" }, [
                  el("pre", {}, [
                    el("code", { "data-test-id": "code-content" }, [
                      text("\n```text?code_stdout&code_event_index=1\norbit-notes.md created successfully\n"),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const markdown = conversation.messages.map((m) => m.markdown).join("\n");
  assert.match(markdown, /```text\norbit-notes\.md created successfully\n```/);
  assert.doesNotMatch(markdown, /code_stdout/);
  assert.doesNotMatch(markdown, /code_event_index/);
});

test("source-less math warnings are aggregated into one counted notice", () => {
  const fixture = doc("https://www.kimi.com/chat/math-many", "Math - Kimi", [
    el("div", { class: "chat-content-list" }, [
      el("div", { class: "chat-content-item chat-content-item-assistant", "data-archer-id": "k-1" }, [
        el("div", { class: "segment-content-box" }, [
          el("div", { class: "markdown-container" }, [
            el("div", { class: "markdown" }, [
              el("div", { class: "paragraph" }, [
                text("Equations: "),
                el("span", { class: "katex" }, [text("a=1")]),
                text(", "),
                el("span", { class: "katex" }, [text("b=2")]),
                text(", "),
                el("span", { class: "katex" }, [text("c=3")]),
                text(", "),
                el("span", { class: "katex" }, [text("d=4")]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
  const mathWarnings = conversation.warnings.filter((w) => w.includes("without an embedded TeX source"));
  assert.equal(mathWarnings.length, 1, "duplicate math notices should collapse into one");
  assert.match(mathWarnings[0], /4 math expressions were rendered without an embedded TeX source/);
  assert.match(mathWarnings[0], /"a=1"/);
  assert.match(conversation.messages[0].markdown, /a=1/);
});

test("title cleanup strips plain ' - Gemini' as well as ' - Google Gemini'", () => {
  for (const title of ["Design Notes - Gemini", "Design Notes - Google Gemini"]) {
    const fixture = doc("https://gemini.google.com/app/title", title, [
      el("div", { "data-test-id": "chat-history-container" }, [
        el("div", { class: "conversation-container", id: "turn1" }, [
          el("user-query", {}, [el("div", { class: "query-text" }, [p([text("Hi")])])]),
        ]),
      ]),
    ]);
    const conversation = exporter.extractConversation(fixture, { url: fixture.location.href });
    assert.equal(conversation.title, "Design Notes");
  }
});

test("Kimi cloned snapshots refine identically to the live DOM path", () => {
  const fixture = doc("https://www.kimi.com/chat/parity", "Parity - Kimi", [
    el("div", { class: "chat-content-list" }, [
      el("div", { class: "chat-content-item chat-content-item-user", "data-archer-id": "k-1" }, [
        el("div", { class: "user-content" }, [el("div", { class: "paragraph" }, [text("Parity question")])]),
      ]),
      el("div", { class: "chat-content-item chat-content-item-assistant", "data-archer-id": "k-2" }, [
        el("div", { class: "segment-content-box" }, [
          el("div", { class: "toolcall-container thinking-container" }, [
            el("div", { class: "toolcall-content" }, [
              el("div", { class: "markdown-container toolcall-content-text" }, [
                el("div", { class: "markdown" }, [el("div", { class: "paragraph" }, [text("Hidden reasoning")])]),
              ]),
            ]),
          ]),
          el("div", { class: "markdown-container" }, [
            el("div", { class: "markdown" }, [el("div", { class: "paragraph" }, [text("Parity answer")])]),
          ]),
        ]),
      ]),
    ]),
  ]);

  const live = exporter.extractConversation(fixture, { url: fixture.location.href });
  const snapshots = exporter.listConversationTurns(fixture).map((turn) => ({
    role: turn.role,
    clone: turn.node.cloneNode(true),
  }));
  const fromSnapshots = exporter.extractConversation(fixture, { url: fixture.location.href, snapshots });

  assert.deepEqual(fromSnapshots.messages, live.messages);
});

test("DeepSeek cloned snapshots refine identically to the live DOM path", () => {
  const fixture = doc("https://chat.deepseek.com/a/chat/s/parity", "Parity - DeepSeek", [
    el("div", { class: "ds-virtual-list-items" }, [
      el("div", { "data-virtual-list-item-key": "0" }, [
        el("div", { class: "ds-message" }, [el("div", { class: "fbb737a4" }, [text("Parity question")])]),
      ]),
      el("div", { "data-virtual-list-item-key": "1" }, [
        el("div", { class: "ds-message" }, [
          el("div", { class: "ds-think-content" }, [
            el("div", { class: "ds-markdown" }, [p([text("Hidden reasoning")])]),
          ]),
          el("div", { class: "ds-markdown ds-assistant-message-main-content" }, [p([text("Parity answer")])]),
        ]),
      ]),
    ]),
  ]);

  const live = exporter.extractConversation(fixture, { url: fixture.location.href });
  const snapshots = exporter.listConversationTurns(fixture).map((turn) => ({
    role: turn.role,
    clone: turn.node.cloneNode(true),
  }));
  const fromSnapshots = exporter.extractConversation(fixture, { url: fixture.location.href, snapshots });

  assert.deepEqual(fromSnapshots.messages, live.messages);
});

test("collectVirtualizedConversation accumulates Kimi turns across virtualized remounts", async () => {
  const turnsData = [
    { id: "k-1", role: "user", text: "First question" },
    { id: "k-2", role: "assistant", text: "First answer", thinking: "Reasoning one" },
    { id: "k-3", role: "user", text: "Second question" },
    { id: "k-4", role: "assistant", code: "print('hi')\nprint('bye')" },
    { id: "k-5", role: "user", text: "Third question" },
  ];

  const fixture = doc("https://www.kimi.com/chat/virtual", "Virtual - Kimi", [
    el("div", { class: "chat-content-list" }, []),
  ]);
  const list = fixture.querySelector(".chat-content-list");

  function mountedRange(scrollTop) {
    const start = Math.max(0, Math.floor(scrollTop / 200) - 1);
    const end = Math.min(turnsData.length, Math.ceil((scrollTop + 400) / 200) + 1);
    return turnsData.slice(start, end);
  }

  function remount(scrollTop) {
    while (list.firstChild) {
      list.removeChild(list.firstChild);
    }
    for (const t of mountedRange(scrollTop)) {
      const item = fixture.createElement("div");
      item.className = `chat-content-item chat-content-item-${t.role}`;
      item.setAttribute("data-archer-id", t.id);
      if (t.role === "user") {
        const content = fixture.createElement("div");
        content.className = "user-content";
        content.textContent = t.text;
        item.appendChild(content);
      } else {
        const box = fixture.createElement("div");
        box.className = "segment-content-box";
        if (t.thinking) {
          const think = fixture.createElement("div");
          think.className = "toolcall-container thinking-container";
          const content = fixture.createElement("div");
          content.className = "toolcall-content";
          const container = fixture.createElement("div");
          container.className = "markdown-container toolcall-content-text";
          const markdown = fixture.createElement("div");
          markdown.className = "markdown";
          markdown.textContent = t.thinking;
          container.appendChild(markdown);
          content.appendChild(container);
          think.appendChild(content);
          box.appendChild(think);
        }
        const container = fixture.createElement("div");
        container.className = "markdown-container";
        const markdown = fixture.createElement("div");
        markdown.className = "markdown";
        if (t.code) {
          const pre = fixture.createElement("pre");
          const code = fixture.createElement("code");
          code.textContent = t.code;
          pre.appendChild(code);
          markdown.appendChild(pre);
        } else {
          markdown.textContent = t.text;
        }
        container.appendChild(markdown);
        box.appendChild(container);
        item.appendChild(box);
      }
      list.appendChild(item);
    }
  }

  let scrollTop = 0;
  const totalHeight = turnsData.length * 200;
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

  assert.equal(collected.snapshots.length, 5, "every virtualized Kimi turn should be snapshotted");
  assert.deepEqual(
    collected.snapshots.map((s) => s.signature),
    ["kimi:id:k-1", "kimi:id:k-2", "kimi:id:k-3", "kimi:id:k-4", "kimi:id:k-5"],
  );
  assert.deepEqual(
    collected.snapshots.map((s) => s.role),
    ["user", "assistant", "user", "assistant", "user"],
  );

  const conversation = exporter.extractConversation(fixture, {
    url: fixture.location.href,
    snapshots: collected.snapshots,
    captureStats: collected.stats,
  });
  assert.deepEqual(
    conversation.messages.map((m) => m.role),
    ["User", "Assistant", "User", "Assistant", "User"],
  );
  const markdown = exporter.serializeMarkdown(conversation, { exportedAt: "2026-04-30T12:00:00.000Z" });
  assert.match(markdown, /First answer/);
  assert.doesNotMatch(markdown, /Reasoning one/);
  assert.match(markdown, /```\nprint\('hi'\)\nprint\('bye'\)\n```/);
});

test("collectVirtualizedConversation accumulates DeepSeek turns keyed by virtual-list position", async () => {
  const rows = [
    { key: "0", kind: "user", text: "First question" },
    { key: "1", kind: "assistant", text: "First answer", thinking: "Reasoning one" },
    { key: "2", kind: "user", text: "Second question" },
    // Streaming tail: reasoning only, no answer marker yet.
    { key: "3", kind: "reasoning-only", thinking: "Reasoning still streaming" },
  ];

  const fixture = doc("https://chat.deepseek.com/a/chat/s/virtual", "Virtual - DeepSeek", [
    el("div", { class: "ds-virtual-list-items" }, []),
  ]);
  const list = fixture.querySelector(".ds-virtual-list-items");

  function mountedRange(scrollTop) {
    const start = Math.max(0, Math.floor(scrollTop / 200) - 1);
    const end = Math.min(rows.length, Math.ceil((scrollTop + 400) / 200) + 1);
    return rows.slice(start, end);
  }

  function remount(scrollTop) {
    while (list.firstChild) {
      list.removeChild(list.firstChild);
    }
    for (const row of mountedRange(scrollTop)) {
      const holder = fixture.createElement("div");
      holder.setAttribute("data-virtual-list-item-key", row.key);
      const message = fixture.createElement("div");
      message.className = "ds-message";
      if (row.kind === "user") {
        message.textContent = row.text;
      } else {
        const think = fixture.createElement("div");
        think.className = "ds-think-content";
        const thinkMarkdown = fixture.createElement("div");
        thinkMarkdown.className = "ds-markdown";
        thinkMarkdown.textContent = row.thinking;
        think.appendChild(thinkMarkdown);
        message.appendChild(think);
        if (row.kind === "assistant") {
          const answer = fixture.createElement("div");
          answer.className = "ds-markdown ds-assistant-message-main-content";
          answer.textContent = row.text;
          message.appendChild(answer);
        }
      }
      holder.appendChild(message);
      list.appendChild(holder);
    }
  }

  let scrollTop = 0;
  const totalHeight = rows.length * 200;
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

  assert.equal(collected.snapshots.length, 4, "every virtualized DeepSeek row should be snapshotted");
  assert.deepEqual(
    collected.snapshots.map((s) => s.signature),
    ["deepseek:key:0", "deepseek:key:1", "deepseek:key:2", "deepseek:key:3"],
  );
  // The reasoning-only tail is classified assistant even without an answer marker.
  assert.deepEqual(
    collected.snapshots.map((s) => s.role),
    ["user", "assistant", "user", "assistant"],
  );

  const conversation = exporter.extractConversation(fixture, {
    url: fixture.location.href,
    snapshots: collected.snapshots,
    captureStats: collected.stats,
  });
  // Thinking off: the streaming tail has no exportable content and drops out.
  assert.deepEqual(
    conversation.messages.map((m) => m.role),
    ["User", "Assistant", "User"],
  );
  const markdown = exporter.serializeMarkdown(conversation, { exportedAt: "2026-04-30T12:00:00.000Z" });
  assert.match(markdown, /First answer/);
  assert.doesNotMatch(markdown, /Reasoning/);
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

// Optional local-only fixture: drop a saved claude.ai transcript (any *.html) into
// _examples/claude/ to exercise the extractor against real Claude DOM. The
// `_examples/` directory is git-ignored, so this test skips automatically when no
// capture is present (e.g. on a fresh clone or in CI).
const claudeExamplesDir = path.join(__dirname, "..", "_examples", "claude");
const claudeSampleName = fs.existsSync(claudeExamplesDir)
  ? fs.readdirSync(claudeExamplesDir).filter((name) => /\.html?$/i.test(name)).sort()[0]
  : undefined;
const claudeSamplePath = claudeSampleName ? path.join(claudeExamplesDir, claudeSampleName) : "";
const claudeSampleExists = Boolean(claudeSampleName);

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

// Committed sanitized fixtures distilled from the real `_examples/` captures (which
// stay uncommitted — see CONTRIBUTING.md). Each keeps the semantic hooks of its
// site with fictional content, so the full jsdom path is exercised in CI.
function extractFixture(file, url, options = {}) {
  const html = fs.readFileSync(path.join(__dirname, "fixtures", file), "utf8");
  const dom = new JSDOM(html, { url });
  const document = dom.window.document;
  const conversation = exporter.extractConversation(document, {
    title: document.title,
    url,
    ...options,
  });
  return { dom, conversation };
}

test("integration: sanitized Kimi fixture extracts with thinking stripped and balanced fences", () => {
  const { dom, conversation } = extractFixture("kimi-sample.html", "https://www.kimi.com/chat/sample");
  const markdown = exporter.serializeMarkdown(conversation, { exportedAt: "2026-05-18T00:00:00.000Z" });

  assert.equal(conversation.site.id, "kimi");
  assert.equal(conversation.title, "Orbit Notes Design Doc");
  assert.deepEqual(conversation.messages.map((m) => m.role), ["User", "Assistant"]);
  assert.match(markdown, /#### Overview/);
  assert.match(markdown, /```python\ndef orbit\(r\):\n    return 2 \* pi \* r\n```/);
  assert.doesNotMatch(markdown, /outline the sections first/, "thinking must be stripped by default");
  assert.doesNotMatch(markdown, /复制/, "sticky code header must be stripped");
  // The flattened KaTeX span exports as visual text with one aggregated warning.
  assert.match(markdown, /r=sqrt\(x\^2\+y\^2\)/);
  const mathWarnings = conversation.warnings.filter((w) => w.includes("without an embedded TeX source"));
  assert.equal(mathWarnings.length, 1);
  assert.match(mathWarnings[0], /1 math expression was rendered/);
  const fenceCount = markdown.split("\n").filter((line) => /^`{3,}/.test(line)).length;
  assert.equal(fenceCount % 2, 0, "code fences must be balanced");

  dom.window.close();
});

test("integration: sanitized Kimi fixture keeps thinking when the option is on", () => {
  const { dom, conversation } = extractFixture("kimi-sample.html", "https://www.kimi.com/chat/sample", {
    includeThinking: true,
  });

  assert.deepEqual(conversation.messages.map((m) => m.role), ["User", "Assistant"]);
  assert.match(conversation.messages[1].markdown, /outline the sections first/);

  dom.window.close();
});

test("integration: sanitized DeepSeek fixture handles a reasoning-only streaming tail", () => {
  const { dom, conversation } = extractFixture("deepseek-sample.html", "https://chat.deepseek.com/a/chat/s/sample");
  const markdown = exporter.serializeMarkdown(conversation, { exportedAt: "2026-05-18T00:00:00.000Z" });

  assert.equal(conversation.site.id, "deepseek");
  assert.equal(conversation.title, "Orbit Notes Design");
  // The reasoning-only turn (key 2) is assistant but exports nothing while
  // thinking is off, so only the two complete messages remain.
  assert.deepEqual(conversation.messages.map((m) => m.role), ["User", "Assistant"]);
  assert.match(markdown, /\| Aspect \| Detail \|/);
  assert.doesNotMatch(markdown, /compare scope and timeline/);
  assert.doesNotMatch(markdown, /still streaming/);

  dom.window.close();
});

test("integration: sanitized DeepSeek fixture exports reasoning-only turns when thinking is on", () => {
  const { dom, conversation } = extractFixture("deepseek-sample.html", "https://chat.deepseek.com/a/chat/s/sample", {
    includeThinking: true,
  });

  assert.deepEqual(conversation.messages.map((m) => m.role), ["User", "Assistant", "Assistant"]);
  assert.match(conversation.messages[1].markdown, /compare scope and timeline/);
  assert.match(conversation.messages[2].markdown, /still streaming/);

  dom.window.close();
});

test("integration: sanitized Gemini fixture recovers math, attachments, and exec output", () => {
  const { dom, conversation } = extractFixture("gemini-sample.html", "https://gemini.google.com/app/sample");
  const markdown = exporter.serializeMarkdown(conversation, { exportedAt: "2026-05-18T00:00:00.000Z" });

  assert.equal(conversation.site.id, "gemini");
  assert.equal(conversation.title, "Orbit Notes Design");
  assert.deepEqual(
    conversation.messages.map((m) => m.role),
    ["User", "Assistant", "User", "Assistant"],
  );
  assert.match(markdown, /\$r=\\sqrt\{x\^2\+y\^2\}\$/);
  assert.match(markdown, /```python\nimport math\n/);
  assert.match(markdown, /\[Generated file: orbit-notes\.csv\]/);
  // The code-execution channel marker is normalized to a plain `text` fence.
  assert.match(markdown, /```text\norbit-notes\.csv created successfully\n```/);
  assert.doesNotMatch(markdown, /code_stdout|code_event_index/);
  assert.doesNotMatch(markdown, /Open/, "the generated-file download button must not leak");
  assert.doesNotMatch(markdown, /Copy code/);
  const fenceCount = markdown.split("\n").filter((line) => /^`{3,}/.test(line)).length;
  assert.equal(fenceCount % 2, 0, "code fences must be balanced");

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
