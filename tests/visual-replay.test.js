// Interactive versions of visuals (step 3b, 2026-12): src/visual-replay.js.
// Source shapes follow the live probe (updates/2026-12-02-visual-replay/PLAN.md);
// the data here is made up. Review fixes: updates/2026-12-02-visual-replay/FIXES.md.
const assert = require("node:assert/strict");
const test = require("node:test");

const replay = require("../src/visual-replay.js");

function decodePoster(poster) {
  const found = /data-source="([A-Za-z0-9+/=]*)"/.exec(poster);
  assert.ok(found, "the poster carries its document");
  return Buffer.from(found[1], "base64").toString("utf8");
}

const dataScript = (html) => [...html.matchAll(/src="data:text\/javascript;base64,([A-Za-z0-9+/=]+)"/g)].map((found) => Buffer.from(found[1], "base64").toString("utf8"));

const claudeMessage = (uuid, parent, sender, content, index = 0) => ({ uuid, parent_message_uuid: parent, sender, content, index });
const widget = (title, code) => ({ type: "tool_use", name: "mcp__visualize__show_widget", input: { title, widget_code: code, loading_messages: ["..."] } });

test("claudeWidgets follows the shown branch and keeps a place for unusable calls", () => {
  const data = {
    current_leaf_message_uuid: "a2",
    chat_messages: [
      claudeMessage("h1", "00000000-0000-4000-8000-000000000000", "human", [{ type: "text", text: "draw" }], 0),
      // An earlier answer the user regenerated: not on the shown branch.
      claudeMessage("a1", "h1", "assistant", [widget("old_chart", "<p>old</p>")], 1),
      claudeMessage("a2", "h1", "assistant", [
        { type: "tool_use", name: "mcp__visualize__read_me", input: { modules: ["chart"] } },
        { type: "tool_result", name: "mcp__visualize__read_me", content: [{ type: "text", text: "guide" }] },
        { type: "text", text: "Here it is." },
        widget("compound_interest_growth", "<canvas></canvas><script>1</script>"),
        { type: "tool_use", name: "mcp__visualize__show_widget", input: { title: "empty", widget_code: "   " } },
        widget("big", "x".repeat(2 * 1024 * 1024 + 1)),
        widget("second_one", "<svg></svg>"),
      ], 2),
    ],
  };
  assert.deepEqual(replay.claudeWidgets(data), [
    { title: "compound_interest_growth", code: "<canvas></canvas><script>1</script>" },
    { title: "empty", code: null },
    { title: "big", code: null },
    { title: "second_one", code: "<svg></svg>" },
  ]);
});

test("claudeWidgets without a usable leaf reads a linear chat in order and a branched one not at all", () => {
  const linear = {
    chat_messages: [
      claudeMessage("a2", "h2", "assistant", [widget("b", "<i>b</i>")], 3),
      claudeMessage("h2", "a1", "human", [], 2),
      claudeMessage("a1", "h1", "assistant", [widget("a", "<i>a</i>")], 1),
      claudeMessage("h1", "root", "human", [], 0),
    ],
  };
  assert.deepEqual(replay.claudeWidgets(linear).map((item) => item.title), ["a", "b"]);
  // Review C1: two revisions of one answer, and no leaf to tell which one shows.
  const branched = {
    current_leaf_message_uuid: "missing",
    chat_messages: [
      claudeMessage("h1", "root", "human", [], 0),
      claudeMessage("a1", "h1", "assistant", [widget("same", "<i>first</i>")], 1),
      claudeMessage("a2", "h1", "assistant", [widget("same", "<i>second</i>")], 2),
    ],
  };
  assert.deepEqual(replay.claudeWidgets(branched), []);
  assert.deepEqual(replay.claudeWidgets(null), []);
  // A cycle in the parents does not hang.
  assert.equal(replay.claudeWidgets({
    current_leaf_message_uuid: "x",
    chat_messages: [claudeMessage("x", "y", "assistant", [widget("t", "<b></b>")]), claudeMessage("y", "x", "human", [])],
  }).length, 1);
});

const chatNode = (id, parent, role, parts) => ({ id, parent, message: role ? { author: { role }, content: { content_type: "text", parts } } : null });

test("chatGptCharts reads genui chart markers on the shown branch", () => {
  const spec = { chartType: "line", meta: { title: "Growth {over} \"30\" years" }, xKey: "year", series: [{ dataKey: "r3", label: "3%" }], data: [{ year: "0", r3: 1 }] };
  const marker = `Text before genui${JSON.stringify({ chart: { content: spec } })} and after.`;
  const data = {
    current_node: "n3",
    mapping: {
      root: chatNode("root", null, null),
      n1: chatNode("n1", "root", "user", ["plot it"]),
      n2: chatNode("n2", "n1", "assistant", [`${marker} genui{"learning_viz":{"type_id":"CIRCLE_AREA"}}`]),
      n3: chatNode("n3", "n2", "assistant", [{ not: "a string" }]),
      other: chatNode("other", "n1", "assistant", [`genui${JSON.stringify({ chart: { content: { ...spec, meta: { title: "Other branch" } } } })}`]),
    },
  };
  const charts = replay.chatGptCharts(data);
  assert.equal(charts.length, 1);
  assert.equal(charts[0].title, "Growth {over} \"30\" years");
  assert.deepEqual(charts[0].spec, spec);
});

test("genuiObjects copes with a marker character, braces in strings and broken JSON", () => {
  const objects = replay.genuiObjects('a genui{"chart":{"content":{"x":"}{"}}} b genui{"broken": } c genui{"ok":1}');
  assert.deepEqual(objects, [{ chart: { content: { x: "}{" } } }, { ok: 1 }]);
  // Review nit: a marker inside a failed one is still found.
  assert.deepEqual(replay.genuiObjects('genui{ "bad genui{"ok":2} " }'), [{ ok: 2 }]);
});

test("matchSources pairs a title only when both sides hold it equally often", () => {
  const entries = [
    { key: "v1-0", title: "Compound interest growth 30yr 3 5 7 pct" },
    { key: "v1-1", title: "Not in the data" },
    { key: "v2-0", title: "Same name" },
    { key: "v3-0", title: "Same name" },
    { key: "v4-0", title: "" },
  ];
  const sources = [
    { title: "compound_interest_growth_30yr_3_5_7_pct", n: 1 },
    { title: "same_name", n: 2 },
    { title: "Same-Name", n: 3 },
  ];
  const matched = replay.matchSources(entries, sources);
  assert.deepEqual([...matched].map(([key, source]) => [key, source.n]), [["v1-0", 1], ["v2-0", 2], ["v3-0", 3]]);
  // Review C1: one picture, two sources of that title (one did not render, or
  // was regenerated): which is which is unknown, so neither is used.
  assert.equal(replay.matchSources([{ key: "a", title: "same name" }], sources).size, 0);
  // An unusable source keeps its place: the second picture does not get the
  // first one's slot.
  const slots = replay.matchSources([{ key: "a", title: "t" }, { key: "b", title: "t" }], [{ title: "t", code: null }, { title: "t", code: "<p>2</p>" }]);
  assert.equal(slots.get("a").code, null);
  assert.equal(slots.get("b").code, "<p>2</p>");
  assert.equal(replay.titleKey("Größe_ü 2"), replay.titleKey("größe ü2"));
});

test("claudeDocument wraps the widget code with the stand-in runtime", () => {
  const doc = replay.claudeDocument('<div class="ti ti-home"></div><svg><g class="c-teal"><rect/></g></svg>');
  assert.match(doc, /^<!doctype html>/);
  assert.match(doc, /--text-primary:#1a1a1a/);
  assert.match(doc, /:root\[data-mode="dark"\] \.c-teal>rect/);
  assert.match(doc, /window\.sendPrompt = function/);
  assert.match(doc, /getAttributeNS\("http:\/\/www\.w3\.org\/1999\/xlink", "href"\)/, "SVG links pass their address, not an object");
  assert.ok(doc.includes(replay.TABLER_CSS_URL), "the icon font, since the code names an icon");
  assert.ok(doc.includes('<body>\n<div class="ti ti-home"></div>'));
  assert.ok(!replay.claudeDocument("<p>no icons</p>").includes(replay.TABLER_CSS_URL));
  assert.equal(replay.claudeDocument("  "), null);
});

test("geminiDocument replays HTML files only, with the storage stand-in first", () => {
  const file = '<!DOCTYPE html>\n<html lang="en">\n<head>\n<title>App</title></head><body><script>localStorage.x = 1</script></body></html>';
  const doc = replay.geminiDocument(file, "html");
  assert.ok(doc.startsWith('<!DOCTYPE html>\n<html lang="en">\n<head><script>'));
  assert.ok(doc.includes("memoryStorage"));
  assert.ok(doc.endsWith("<title>App</title></head><body><script>localStorage.x = 1</script></body></html>"));
  assert.ok(replay.geminiDocument("<!-- app -->\n<html><body>x</body></html>").includes("memoryStorage"), "no language: a file that starts like a page");
  // Review C6/G2: a React canvas is source code, not a page.
  const react = "import React from 'react';\nexport default function App() { return <div>Hi</div>; }";
  assert.equal(replay.geminiDocument(react, "javascript"), null);
  assert.equal(replay.geminiDocument(react), null);
  assert.equal(replay.geminiDocument(file, "typescriptreact"), null);
  assert.equal(replay.geminiDocument("<div>fragment</div>"), null);
  assert.equal(replay.geminiDocument(""), null);
});

test("chatGptChartDocument redraws supported charts and keeps the data inert", () => {
  const spec = {
    chartType: "Line",
    meta: { title: "Title </script><script>alert(1)</script>", description: "d", footer: "f" },
    xKey: "year",
    series: [{ dataKey: "r", label: "R", valuePrefix: "$", valueFormat: "compact" }],
    yAxisMin: 0,
    data: [{ year: "0", r: 1 }, { year: "1", r: 2 }],
  };
  const doc = replay.chatGptChartDocument(spec);
  assert.ok(doc.includes(`<script src="${replay.CHART_JS_URL}"></script>`));
  assert.ok(!doc.includes("</script><script>alert(1)"), "a title cannot close the script");
  const literal = /window\.CHART_SPEC = (.*);\n/.exec(doc)[1];
  assert.ok(!literal.includes("<"));
  // eslint-disable-next-line no-new-func
  assert.equal(new Function(`return ${literal}`)().meta.title, spec.meta.title);
  assert.equal(new Function(`return ${literal}`)().chartType, "line");
  // Numbers follow the chart's language (live test: "$8万" beside English labels).
  assert.match(doc, /\\p\{Script=Latin\}/u);
  assert.match(doc, /new Intl\.NumberFormat\(locale,/);
  assert.equal(replay.chatGptChartDocument({ ...spec, chartType: "pie" }), null);
  assert.equal(replay.chatGptChartDocument({ ...spec, data: [] }), null);
  assert.equal(replay.chatGptChartDocument({ ...spec, series: [{ label: "no key" }] }), null);
});

test("posterDocument carries the document as base64 and switches to a blob: copy of it", () => {
  const doc = "<!doctype html><p>Ünïcödé 中文 \u{1F600} & \"quotes\"</p><script>x()</script>";
  const poster = replay.posterDocument(doc);
  assert.equal(decodePoster(poster), doc);
  assert.ok(!poster.includes("x()"));
  // The poster's script is the same for every visual.
  const script = (text) => /<script>([\s\S]*)<\/script>/.exec(text)[1];
  assert.equal(script(poster), script(replay.posterDocument("<p>other</p>")));
  // Review C3: no document.write into the srcdoc document (whose base URL is
  // the saved file's path); a blob: document of its own instead.
  assert.match(script(poster), /IntersectionObserver/);
  assert.match(script(poster), /location\.replace\(URL\.createObjectURL\(new Blob\(\[bytes\]/);
  assert.ok(!/document\.write/.test(script(poster)));
  assert.match(script(poster), /button\.textContent = "Run"/, "without IntersectionObserver the reader starts it");
});

test("libraryTags and libraryHosts see only live script and stylesheet tags", () => {
  const doc = [
    '<script src="https://cdn.tailwindcss.com"></script>',
    '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>',
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter&amp;display=swap">',
    "<script src=https://cdnjs.cloudflare.com/x.js></script>",
    '<!-- <script src="https://commented.example/a.js"></script> -->',
    '<script>var t = \'<script src="https://in-a-string.example/b.js"></scr\' + \'ipt><link rel="stylesheet" href="https://in-a-string.example/c.css">\';</script>',
    '<template><script src="https://template.example/d.js"></script></template>',
    '<textarea><link rel="stylesheet" href="https://textarea.example/e.css"></textarea>',
    '<script src="https://inline-body.example/f.js">run()</script>',
    '<img src="https://images.example/x.png">',
  ].join("\n");
  assert.deepEqual(replay.libraryHosts(doc), ["cdn.tailwindcss.com", "fonts.googleapis.com", "cdnjs.cloudflare.com"]);
  assert.equal(replay.libraryTags(doc)[1].url, "https://fonts.googleapis.com/css2?family=Inter&display=swap", "character references decoded");
});

test("embedLibraries saves scripts as data: addresses and stylesheets inline, fonts within the budget", async () => {
  const fetched = [];
  const resources = {
    "https://cdn.example/lib.js": { body: 'window.lib = "</script><!-- x"; a<!--b', url: "https://cdn.example/lib.js" },
    "https://fonts.example/css?family=A&display=swap": {
      body: "@font-face{font-family:A;src:url(./a.woff2) format('woff2'),url(./a.ttf) format('truetype')}@font-face{font-family:B;src:url(https://fonts.example/b.woff2) format('woff2')}.x{background:url(img/bg.png);clip-path:url(#clip)}@import url(more.css);",
      // Served from where the redirect led: relative addresses resolve there.
      url: "https://fonts.example/v2/css",
    },
    "https://fonts.example/v2/a.woff2": { body: "data:font/woff2;base64,AAAA" },
    "https://fonts.example/b.woff2": { body: `data:font/woff2;base64,${"B".repeat(400)}` },
  };
  const fetchResource = async (url, as) => {
    fetched.push(`${as} ${url}`);
    return Object.prototype.hasOwnProperty.call(resources, url) ? resources[url] : null;
  };
  const doc = [
    '<head><script src="https://cdn.example/lib.js" id="lib" crossorigin="anonymous" data-note="uses defer and async"></script>',
    '<link rel="stylesheet" media="screen" href="https://fonts.example/css?family=A&amp;display=swap">',
    '<script type="module" src="https://esm.example/m.js"></script>',
    '<script src="https://cdn.example/pinned.js" integrity="sha384-x"></script>',
    '<script src="https://cdn.example/late.js" defer></script>',
    '<script src="https://cdn.example/missing.js"></script>',
    '<!-- <link rel="stylesheet" href="https://commented.example/x.css"> -->',
    '<script>inline()</script></head>',
  ].join("\n");
  const result = await replay.embedLibraries(doc, fetchResource, { fontBytes: 100 });
  assert.equal(result.embedded, 2);
  assert.deepEqual(result.failed.sort(), [
    "https://cdn.example/late.js",
    "https://cdn.example/missing.js",
    "https://cdn.example/pinned.js",
    "https://esm.example/m.js",
    "https://fonts.example/b.woff2",
    "https://fonts.example/v2/more.css",
  ]);
  // The script's exact text, untouched, other attributes kept.
  assert.deepEqual(dataScript(result.html), ['window.lib = "</script><!-- x"; a<!--b']);
  assert.match(result.html, /<script id="lib" data-note="uses defer and async" src="data:text\/javascript;base64,/);
  assert.ok(result.html.includes("<script>inline()</script>"));
  assert.ok(result.html.includes('<script type="module" src="https://esm.example/m.js"></script>'));
  assert.ok(result.html.includes('<script src="https://cdn.example/pinned.js" integrity="sha384-x"></script>'));
  assert.ok(result.html.includes('<script src="https://cdn.example/late.js" defer></script>'));
  // The WOFF2 face only, resolved against the stylesheet's final address; the
  // second font does not fit the budget and stays remote; fragments stay.
  assert.ok(result.html.includes('<style media="screen">@font-face{font-family:A;src:url("data:font/woff2;base64,AAAA") format(\'woff2\')}'), result.html);
  assert.ok(!result.html.includes("a.ttf"));
  assert.ok(result.html.includes('url("https://fonts.example/b.woff2")'));
  assert.ok(result.html.includes('url("https://fonts.example/v2/img/bg.png")'));
  assert.ok(result.html.includes("clip-path:url(#clip)"));
  assert.ok(!fetched.some((line) => /a\.ttf|commented|late|pinned|esm\.example/.test(line)), fetched.join("\n"));
});

test("embedLibraries keeps fonts and libraries within the document budget", async () => {
  const doc = '<script src="https://cdn.example/big.js"></script>';
  const result = await replay.embedLibraries(doc, async () => ({ body: "x".repeat(50) }), { maxBytes: 10 });
  assert.equal(result.embedded, 0);
  assert.deepEqual(result.failed, ["https://cdn.example/big.js"]);
  assert.equal(result.html, doc);
  // Review C9/G5: a small stylesheet fits, its font would not.
  const css = '<link rel="stylesheet" href="https://fonts.example/a.css">';
  const fonts = await replay.embedLibraries(css, async (url) => (url.endsWith(".css")
    ? { body: "@font-face{src:url(a.woff2)}", url }
    : { body: `data:font/woff2;base64,${"A".repeat(5000)}` }), { maxBytes: 200 });
  assert.ok(fonts.bytes <= 200, `charged ${fonts.bytes}`);
  assert.deepEqual(fonts.failed, ["https://fonts.example/a.woff2"]);
  assert.ok(fonts.html.includes('url("https://fonts.example/a.woff2")'));
});

// Codex re-check (2026-12-02): the scanner reads tags as HTML does.
test("libraryTags ignores markup in attributes, nested templates and custom elements", () => {
  const doc = [
    '<div data-example=\'<link rel="stylesheet" href="https://attr.example/a.css">\'></div>',
    '<template><template></template><link rel="stylesheet" href="https://nested.example/b.css"></template>',
    '<link-preview rel="stylesheet" href="https://custom.example/c.css"></link-preview>',
    '<link rel="stylesheet" title="a > b" href="https://real.example/d.css" integrity="sha384-x">',
    "<script src=\"https://docs.example/e.js\">/* documentation */ // more\n</script>",
  ].join("\n");
  const tags = replay.libraryTags(doc);
  assert.deepEqual(tags.map((tag) => tag.url), ["https://real.example/d.css", "https://docs.example/e.js"]);
  assert.ok(tags[0].attributes.has("integrity"), "an attribute after a quoted > is still seen");
});

test("embedLibraries leaves switchable stylesheets alone and makes @import addresses absolute", async () => {
  const doc = [
    '<link rel="alternate stylesheet" title="Dark" href="https://cdn.example/dark.css">',
    '<link rel="stylesheet" id="theme" href="https://cdn.example/theme.css">',
    '<link rel="stylesheet" href="https://cdn.example/dir/main.css">',
  ].join("\n");
  const fetched = [];
  const result = await replay.embedLibraries(doc, async (url) => {
    fetched.push(url);
    return { body: '@import "parts/base.css";\n@import url(more.css) screen;\na{}', url: "https://cdn.example/v2/dir/main.css" };
  });
  assert.deepEqual(fetched, ["https://cdn.example/dir/main.css"]);
  assert.ok(result.html.includes('@import url("https://cdn.example/v2/dir/parts/base.css");'), result.html);
  assert.ok(result.html.includes('@import url("https://cdn.example/v2/dir/more.css") screen;'), result.html);
  assert.ok(result.html.includes('<link rel="alternate stylesheet" title="Dark" href="https://cdn.example/dark.css">'));
  assert.deepEqual(result.failed.sort(), [
    "https://cdn.example/dark.css",
    "https://cdn.example/theme.css",
    "https://cdn.example/v2/dir/more.css",
    "https://cdn.example/v2/dir/parts/base.css",
  ]);
});

test("geminiDocument puts the storage stand-in after the real <head>, not one in a comment", () => {
  const file = "<!-- the <head> holds the styles -->\n<!DOCTYPE html><html><head><title>A</title></head><body></body></html>";
  const doc = replay.geminiDocument(file, "html");
  assert.ok(doc.startsWith("<!-- the <head> holds the styles -->\n<!DOCTYPE html><html><head><script>"), doc.slice(0, 120));
});

test("chatGptCharts ignores markers quoted in code", () => {
  const spec = (value) => JSON.stringify({ chart: { content: { chartType: "bar", meta: { title: "Same" }, xKey: "x", series: [{ dataKey: "v" }], data: [{ x: "a", v: value }] } } });
  const data = {
    current_node: "n2",
    mapping: {
      n1: chatNode("n1", null, "assistant", [`Real: genui${spec(1)}`]),
      n2: chatNode("n2", "n1", "assistant", [`The format looks like this:\n\n\`\`\`json\ngenui${spec(2)}\n\`\`\`\n\nor inline \`genui${spec(3)}\`.`]),
    },
  };
  const charts = replay.chatGptCharts(data);
  assert.equal(charts.length, 1);
  assert.equal(charts[0].spec.data[0].v, 1);
});

test("genuiObjects finds a chart right after a code block and keeps backticks inside its JSON", () => {
  const spec = (value, description) => JSON.stringify({ chart: { content: { chartType: "bar", meta: { title: "T", description }, xKey: "x", series: [{ dataKey: "v" }], data: [{ x: "a", v: value }] } } });
  const text = "Code:\n```python\nprint(1)\nprint(2)\n```\ngenui" + spec(5, "Timing for `Array.sort()` versus `toSorted()`.") +
    "\n\nQuoted: ``genui" + spec(6, "x") + "`` and an odd ` backtick, then genui" + spec(7, "y");
  assert.deepEqual(replay.genuiObjects(text).map((object) => [object.chart.content.data[0].v, object.chart.content.meta.description]), [
    [5, "Timing for `Array.sort()` versus `toSorted()`."],
    [7, "y"],
  ]);
});

// Gemini final pass: module imports are import specifiers only; fonts in use
// order, apart from the libraries' share of requests.
test("remoteImports takes import specifiers and import maps, not every address in module code", () => {
  const doc = [
    '<script type="importmap">{"imports":{"three":"https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js"}}</script>',
    '<script type="module">import * as THREE from "three"; import { x } from "https://esm.sh/x@1"; import "https://unpkg.com/side@1";',
    'const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"); link.href = "https://example.org/docs";</script>',
    '<script>const later = () => import("https://cdn.skypack.dev/y");</script>',
  ].join("\n");
  assert.deepEqual(replay.remoteImports(doc).sort(), [
    "https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js",
    "https://cdn.skypack.dev/y",
    "https://esm.sh/x@1",
    "https://unpkg.com/side@1",
  ]);
});

// Codex re-check 2026-12-03: a page's own module that the export linked in
// (an import map entry with a data: address) still names what it loads from
// the web.
test("remoteImports reads the web imports of a page's own modules linked in its import map", () => {
  const encode = (text) => Buffer.from(text, "utf8").toString("base64");
  const chart = encode("import * as d3 from \"https://cdn.jsdelivr.net/npm/d3@7/+esm\";\nexport const size = 2; // ü");
  const map = JSON.stringify({ imports: {
    "cmx-file/js/chart.js": `data:text/javascript;base64,${chart}`,
    "cmx-file/data.json": `data:application/json;base64,${encode("{\"url\": \"https://example.org/x.js\"}")}`,
    "cmx-file/bad.js": "data:text/javascript;base64,%%%",
  } });
  const doc = `<script type="importmap">${map}</script><script type="module">import { size } from "cmx-file/js/chart.js";</script>`;
  assert.deepEqual(replay.remoteImports(doc), ["https://cdn.jsdelivr.net/npm/d3@7/+esm"]);
});

test("embedLibraries saves Latin font subsets first when the budget runs short", async () => {
  const css = ["cyrillic", "greek", "latin-ext", "latin"].map((subset) => `/* ${subset} */\n@font-face{font-family:A;src:url(https://fonts.example/${subset}.woff2) format('woff2')}`).join("\n");
  const result = await replay.embedLibraries('<link rel="stylesheet" href="https://fonts.example/css">', async (url) => (url.endsWith("/css")
    ? { body: css, url }
    : { body: `data:font/woff2;base64,${"A".repeat(100)}` }), { fontBytes: 260 });
  assert.deepEqual(result.failed.sort(), ["https://fonts.example/cyrillic.woff2", "https://fonts.example/greek.woff2"]);
  assert.ok(!result.html.includes("latin.woff2") && !result.html.includes("latin-ext.woff2"));
});
