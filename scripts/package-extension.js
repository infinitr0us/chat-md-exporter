// Builds the distributable extension from the working tree:
//
//   dist/chat-md-exporter-v2/              clean unpacked folder (Load unpacked / copy anywhere)
//   dist/chat-md-exporter-v2-<version>.zip same folder, zipped, for GitHub releases
//
// Only runtime files ship (no tests, scripts, node_modules, or captures). The
// file list is checked against everything the manifest and HTML pages reference,
// so a newly added runtime file cannot silently be left out. No dependencies:
// the ZIP is written directly (deflate via node:zlib).
//
// Usage: npm run package

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const FOLDER = "chat-md-exporter-v2";

const RUNTIME_FILES = [
  "manifest.json",
  "LICENSE",
  "README.md",
  "popup.html",
  "popup.css",
  "popup.js",
  "options.html",
  "options.js",
  "offscreen.html",
  "offscreen.js",
  "icons/icon-16.png",
  "icons/icon-32.png",
  "icons/icon-48.png",
  "icons/icon-128.png",
  "src/background.js",
  "src/content-script.js",
  "src/exporter-core.js",
  "src/options-defaults.js",
  "src/page-math-sources.js",
  "src/html-export.js",
  "src/visual-replay.js",
  "src/site-content.js",
  "vendor/markdown-it/markdown-it.min.js",
  "vendor/markdown-it/LICENSE",
  "vendor/temml/temml.min.js",
  "vendor/temml/temml-assets.js",
  "vendor/temml/LICENSE",
];

function referencedFiles() {
  const refs = new Set([
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_ui.page,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    "offscreen.html",
  ]);
  // Files the service worker injects into tabs.
  const background = fs.readFileSync(path.join(root, manifest.background.service_worker), "utf8");
  for (const match of background.matchAll(/"((?:(?:src|vendor)\/)?[\w./-]+\.js)"/g)) {
    if (fs.existsSync(path.join(root, match[1]))) refs.add(match[1]);
  }
  // Scripts and stylesheets the extension pages load.
  for (const page of [manifest.action.default_popup, manifest.options_ui.page, "offscreen.html"]) {
    const html = fs.readFileSync(path.join(root, page), "utf8");
    for (const match of html.matchAll(/(?:src|href)="([^"#?]+)"/g)) {
      refs.add(match[1]);
    }
  }
  return refs;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

function writeZip(zipPath, entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const { time, day } = dosDateTime(new Date());
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBytes, compressed);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4); // version made by
    header.writeUInt16LE(20, 6); // version needed
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(day, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(nameBytes.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(zipPath, Buffer.concat([...chunks, ...central, end]));
}

const missing = [...referencedFiles()].filter((file) => !RUNTIME_FILES.includes(file));
if (missing.length > 0) {
  throw new Error(`Runtime files referenced but not packaged: ${missing.join(", ")} — add them to RUNTIME_FILES.`);
}

const distDir = path.join(root, "dist");
const unpackedDir = path.join(distDir, FOLDER);
fs.rmSync(unpackedDir, { recursive: true, force: true });
const entries = [];
for (const file of RUNTIME_FILES) {
  const source = path.join(root, file);
  if (!fs.existsSync(source)) {
    throw new Error(`Missing runtime file: ${file}`);
  }
  const data = fs.readFileSync(source);
  const target = path.join(unpackedDir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
  entries.push({ name: `${FOLDER}/${file}`, data });
}

const zipPath = path.join(distDir, `${FOLDER}-${manifest.version}.zip`);
writeZip(zipPath, entries);
console.log(`Unpacked extension: ${path.relative(root, unpackedDir)}`);
console.log(`Release archive:    ${path.relative(root, zipPath)} (${entries.length} files, ${fs.statSync(zipPath).size} bytes)`);
