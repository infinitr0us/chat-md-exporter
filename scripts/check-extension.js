const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const manifestPath = path.join(root, "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

if (manifest.manifest_version !== 3) {
  throw new Error("manifest.json must use Manifest V3.");
}

const minimumChromeVersion = Number.parseInt(manifest.minimum_chrome_version, 10);
if (!Number.isFinite(minimumChromeVersion) || minimumChromeVersion < 116) {
  throw new Error("manifest.json must require Chrome 116+ for chrome.runtime.getContexts (offscreen detection).");
}

for (const permission of ["activeTab", "scripting", "downloads", "storage", "offscreen"]) {
  if (!manifest.permissions.includes(permission)) {
    throw new Error(`Missing permission: ${permission}`);
  }
}

if (!manifest.icons || !manifest.action || !manifest.action.default_icon) {
  throw new Error("manifest.json must declare icons and action.default_icon.");
}

if (!manifest.background || !manifest.background.service_worker) {
  throw new Error("manifest.json must declare background.service_worker.");
}

// Chrome Web Store rejects a manifest description longer than 132 characters.
if (typeof manifest.description !== "string" || manifest.description.length === 0) {
  throw new Error("manifest.json must declare a non-empty description.");
}
if (manifest.description.length > 132) {
  throw new Error(
    `manifest.json description is ${manifest.description.length} characters; Chrome limits it to 132.`,
  );
}

if (!manifest.options_ui || !manifest.options_ui.page) {
  throw new Error("manifest.json must declare options_ui.page.");
}

for (const size of ["16", "32", "48", "128"]) {
  const iconPath = path.join(root, manifest.icons[size]);
  if (!fs.existsSync(iconPath)) {
    throw new Error(`Missing icon file referenced by manifest: ${iconPath}`);
  }
}

const referencedFiles = [
  "popup.js",
  "popup.html",
  "options.html",
  "options.js",
  "offscreen.html",
  "offscreen.js",
  manifest.background.service_worker,
  "src/content-script.js",
  "src/exporter-core.js",
  "src/options-defaults.js",
  "src/page-math-sources.js",
  "src/html-export.js",
  "src/visual-replay.js",
  "src/site-content.js",
  "vendor/markdown-it/markdown-it.min.js",
  "vendor/temml/temml.min.js",
  "vendor/temml/temml-assets.js",
  // Referenced by the "scan" npm script and the README; a missing or unparseable
  // copy here usually means the file was left out of the release commit.
  "scripts/scan-leaks.js",
  "scripts/package-extension.js",
  "scripts/vendor-libs.js",
];

for (const file of referencedFiles) {
  const filePath = path.join(root, file);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing referenced file: ${filePath}`);
  }
  if (file.endsWith(".js")) {
    const source = fs.readFileSync(filePath, "utf8");
    new vm.Script(source, { filename: file });
  }
}

// The background worker skips re-injecting the exporter core when the copy in the
// tab already carries the expected __version — the two constants must never drift.
const coreSource = fs.readFileSync(path.join(root, "src/exporter-core.js"), "utf8");
const backgroundSource = fs.readFileSync(path.join(root, manifest.background.service_worker), "utf8");
const coreVersion = /const CORE_VERSION = (\d+);/.exec(coreSource);
const expectedVersion = /const EXPECTED_CORE_VERSION = (\d+);/.exec(backgroundSource);
if (!coreVersion || !expectedVersion || coreVersion[1] !== expectedVersion[1]) {
  throw new Error(
    `CORE_VERSION (${coreVersion && coreVersion[1]}) and EXPECTED_CORE_VERSION (${expectedVersion && expectedVersion[1]}) must match.`,
  );
}

// Same for the HTML export's renderer.
const htmlSource = fs.readFileSync(path.join(root, "src/html-export.js"), "utf8");
const htmlVersion = /const HTML_EXPORT_VERSION = (\d+);/.exec(htmlSource);
const expectedHtmlVersion = /const EXPECTED_HTML_EXPORT_VERSION = (\d+);/.exec(backgroundSource);
if (!htmlVersion || !expectedHtmlVersion || htmlVersion[1] !== expectedHtmlVersion[1]) {
  throw new Error(
    `HTML_EXPORT_VERSION (${htmlVersion && htmlVersion[1]}) and EXPECTED_HTML_EXPORT_VERSION (${expectedHtmlVersion && expectedHtmlVersion[1]}) must match.`,
  );
}

// And for the interactive versions of visuals.
const replaySource = fs.readFileSync(path.join(root, "src/visual-replay.js"), "utf8");
const replayVersion = /const REPLAY_VERSION = (\d+);/.exec(replaySource);
const expectedReplayVersion = /const EXPECTED_REPLAY_VERSION = (\d+);/.exec(backgroundSource);
if (!replayVersion || !expectedReplayVersion || replayVersion[1] !== expectedReplayVersion[1]) {
  throw new Error(
    `REPLAY_VERSION (${replayVersion && replayVersion[1]}) and EXPECTED_REPLAY_VERSION (${expectedReplayVersion && expectedReplayVersion[1]}) must match.`,
  );
}

// And for the site data reader.
const siteContentSource = fs.readFileSync(path.join(root, "src/site-content.js"), "utf8");
const siteContentVersion = /const SITE_CONTENT_VERSION = (\d+);/.exec(siteContentSource);
const expectedSiteContentVersion = /const EXPECTED_SITE_CONTENT_VERSION = (\d+);/.exec(backgroundSource);
if (!siteContentVersion || !expectedSiteContentVersion || siteContentVersion[1] !== expectedSiteContentVersion[1]) {
  throw new Error(
    `SITE_CONTENT_VERSION (${siteContentVersion && siteContentVersion[1]}) and EXPECTED_SITE_CONTENT_VERSION (${expectedSiteContentVersion && expectedSiteContentVersion[1]}) must match.`,
  );
}

// Manifest, package manifest, and lockfile must agree on the version.
const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const lockfile = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
if (manifest.version !== packageJson.version || manifest.version !== lockfile.version) {
  throw new Error(
    `Version mismatch: manifest.json=${manifest.version}, package.json=${packageJson.version}, package-lock.json=${lockfile.version}.`,
  );
}

console.log("Extension manifest, icons, and JavaScript syntax checks passed.");
