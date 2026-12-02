// The HTML export's libraries exactly as the extension ships them (vendor/), each
// loaded as a classic script into one shared global, as in the tab.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const VENDOR_FILES = ["vendor/markdown-it/markdown-it.min.js", "vendor/temml/temml.min.js", "vendor/temml/temml-assets.js"];
let cached = null;

function libraries() {
  if (!cached) {
    const context = {};
    vm.createContext(context);
    for (const file of VENDOR_FILES) {
      vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), context, { filename: file });
    }
    cached = {
      markdownit: context.markdownit,
      temml: context.temml,
      temmlAssets: context.ChatMarkdownExporterTemmlAssets,
    };
  }
  return cached;
}

module.exports = { libraries };
