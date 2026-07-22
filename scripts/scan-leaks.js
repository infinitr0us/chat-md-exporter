// Scans a saved "Webpage, Complete" chat capture for personal-data leaks before it
// is used as a local fixture (see _examples/) or distilled into tests/fixtures/.
//
// Saved chat pages embed far more than the conversation: sidebar history titles,
// the account name/email/avatar, and (some sites) live session tokens in serialized
// state. This script surfaces those so they can be scrubbed.
//
// Usage:
//   npm run scan -- "_examples/kimi/Kimi.html" [more.html ...]
//
// Exit code is 1 when the raw sweeps (emails, bearer-token runs, avatar URLs) find
// anything suspicious. The DOM sections (anchors, images, identity-ish elements)
// are informational and always need human review — a scrubbed capture legitimately
// shows "Test User" rows. Vendor asset dirs (*_files/) are mostly benign framework
// code; grep them separately if paranoid.

const fs = require("node:fs");
const path = require("node:path");
const { JSDOM, VirtualConsole } = require("jsdom");

const MAX_ROWS = 80;

// Strings that are fine to see in a capture: synthetic fixture data, scrub output,
// and addresses shipped inside the platforms' own bundles.
const BENIGN_PATTERN = /@example\.com$|@google\.com$|@deepseek\.com$|@anthropic\.com$|REDACTED/;

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// JWS/JWE runs (ChatGPT accessToken/sessionToken leak this way). Base64 blobs
// without dot-separated parts (e.g. origin-trial tokens) are not flagged.
const TOKEN_PATTERN = /eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*){1,4}/g;
// Google avatar URLs embed a permanent per-account hash.
const AVATAR_URL_PATTERN = /https:\/\/lh\d\.googleusercontent\.com\/[A-Za-z0-9/_=-]{5,120}/g;

function unique(values) {
  return [...new Set(values)];
}

function sweepRawText(html) {
  const findings = [];
  for (const [label, pattern] of [
    ["email", EMAIL_PATTERN],
    ["bearer token", TOKEN_PATTERN],
    ["avatar URL", AVATAR_URL_PATTERN],
  ]) {
    for (const match of unique(html.match(pattern) || [])) {
      if (BENIGN_PATTERN.test(match)) {
        continue;
      }
      findings.push(`${label}: ${match.length > 90 ? `${match.slice(0, 87)}...` : match}`);
    }
  }
  return findings;
}

function collectRows(iterable, toRow) {
  const rows = [];
  const seen = new Set();
  for (const item of iterable) {
    const row = toRow(item);
    if (!row || seen.has(row)) {
      continue;
    }
    seen.add(row);
    rows.push(row);
    if (rows.length >= MAX_ROWS) {
      rows.push("...(truncated)");
      break;
    }
  }
  return rows;
}

function scanDom(html) {
  const virtualConsole = new VirtualConsole(); // swallow jsdom CSS-parse noise
  const document = new JSDOM(html, { virtualConsole }).window.document;
  const sections = [];

  sections.push([
    "sidebar / chat-like anchors (other conversations leak here)",
    collectRows(document.querySelectorAll("a[href]"), (anchor) => {
      const href = anchor.getAttribute("href") || "";
      if (/^(javascript:|#|mailto:)/.test(href)) {
        return null;
      }
      if (!/chat|conversation|\/c\/|\/g\/|cowork|project/i.test(href)) {
        return null;
      }
      const text = (anchor.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80);
      return `${href.slice(0, 110)}  ::  "${text}"`;
    }),
  ]);

  sections.push([
    "images (avatars leak via src/alt)",
    collectRows(document.querySelectorAll("img"), (img) => {
      const src = (img.getAttribute("src") || "").slice(0, 110);
      const alt = (img.getAttribute("alt") || "").slice(0, 60);
      return `${src}  ::  "${alt}"`;
    }),
  ]);

  const identitySelector =
    "[class*='user'],[class*='avatar'],[class*='account'],[class*='profile']," +
    "[class*='email'],[class*='phone'],[class*='nickname'],[id*='account'],[id*='user']";
  sections.push([
    "identity-ish elements (class :: text)",
    collectRows(document.querySelectorAll(identitySelector), (element) => {
      const label = (element.getAttribute("class") || element.id || "").slice(0, 60);
      const text = (element.textContent || "").trim().replace(/\s+/g, " ");
      if (!text || text.length > 90) {
        return null; // skip empty nodes and huge containers
      }
      return `[${label}]  ::  "${text}"`;
    }),
  ]);

  sections.push([
    "aria-labels with identity hints",
    collectRows(document.querySelectorAll("[aria-label]"), (element) => {
      const value = element.getAttribute("aria-label");
      if (!/account|@|profile|signed|登录|账号|账户|用户/i.test(value)) {
        return null;
      }
      return `"${value.slice(0, 140).replace(/\s+/g, " ")}"`;
    }),
  ]);

  return { title: document.title, sections };
}

function scanFile(file) {
  const html = fs.readFileSync(file, "utf8");
  const { title, sections } = scanDom(html);

  console.log(`\n## ${file}`);
  console.log(`title: ${title}`);
  const savedFrom = html.match(/saved from url=[^>]*/);
  if (savedFrom) {
    console.log(`saved-from: ${savedFrom[0].slice(0, 160)}`);
  }

  for (const [heading, rows] of sections) {
    console.log(`\n### ${heading}`);
    for (const row of rows) {
      console.log(`  ${row}`);
    }
    if (!rows.length) {
      console.log("  (none)");
    }
  }

  const findings = sweepRawText(html);
  console.log("\n### raw sweep (emails / bearer tokens / avatar URLs)");
  for (const finding of findings) {
    console.log(`  LEAK? ${finding}`);
  }
  if (!findings.length) {
    console.log("  clean");
  }
  return findings.length;
}

const files = process.argv.slice(2);
if (!files.length) {
  console.error('Usage: npm run scan -- "<capture.html>" [more.html ...]');
  process.exit(2);
}

let suspicious = 0;
for (const file of files) {
  if (!fs.existsSync(file)) {
    throw new Error(`No such file: ${file}`);
  }
  suspicious += scanFile(path.relative(process.cwd(), file) || file);
}

if (suspicious > 0) {
  console.error(`\n${suspicious} suspicious raw-sweep finding(s) — scrub before using this capture.`);
  process.exit(1);
}
console.log("\nRaw sweeps clean. Review the DOM sections above before sharing the capture.");
