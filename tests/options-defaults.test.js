const assert = require("node:assert/strict");
const test = require("node:test");

const { DEFAULTS, loadOptions } = require("../src/options-defaults.js");

function fakeChromeStorage({ sync = {}, local = {}, fail = false } = {}) {
  const makeArea = (data) => ({
    _data: data,
    async get(keys) {
      if (fail) throw new Error("storage unavailable");
      const out = {};
      for (const key of keys) {
        if (key in data) out[key] = data[key];
      }
      return out;
    },
    async set(values) {
      if (fail) throw new Error("storage unavailable");
      Object.assign(data, values);
    },
    async remove(keys) {
      for (const key of keys) {
        delete data[key];
      }
    },
  });
  return { storage: { sync: makeArea(sync), local: makeArea(local) } };
}

async function withChrome(chrome, run) {
  const previous = globalThis.chrome;
  globalThis.chrome = chrome;
  try {
    return await run();
  } finally {
    if (previous === undefined) {
      delete globalThis.chrome;
    } else {
      globalThis.chrome = previous;
    }
  }
}

test("option defaults expose the shape the options page and content script consume", () => {
  assert.deepEqual(Object.keys(DEFAULTS).sort(), ["filenameTemplate", "includeThinking", "saveAs"]);
  assert.equal(DEFAULTS.includeThinking, false);
  assert.equal(DEFAULTS.saveAs, true);
  assert.equal(DEFAULTS.filenameTemplate, "{site}-{title}-{timestamp}.md");
});

test("loadOptions returns defaults on a fresh install", async () => {
  const chrome = fakeChromeStorage();
  const options = await withChrome(chrome, () => loadOptions());
  assert.deepEqual(options, DEFAULTS);
});

test("loadOptions migrates pre-0.3 local settings into sync storage", async () => {
  const local = {
    includeThinking: true,
    filenameTemplate: "{title}.md",
    saveAs: false,
  };
  const chrome = fakeChromeStorage({ local });
  const options = await withChrome(chrome, () => loadOptions());

  assert.deepEqual(options, { includeThinking: true, filenameTemplate: "{title}.md", saveAs: false });
  assert.deepEqual(
    chrome.storage.sync._data,
    { includeThinking: true, filenameTemplate: "{title}.md", saveAs: false },
    "values were copied into sync storage",
  );
  assert.deepEqual(chrome.storage.local._data, {}, "migrated local keys were removed");
});

test("loadOptions leaves sync-only state untouched", async () => {
  const sync = { includeThinking: true };
  const chrome = fakeChromeStorage({ sync });
  const options = await withChrome(chrome, () => loadOptions());
  assert.equal(options.includeThinking, true);
  assert.equal(options.filenameTemplate, DEFAULTS.filenameTemplate);
  assert.deepEqual(chrome.storage.sync._data, { includeThinking: true }, "no rewrite of sync storage");
});

test("loadOptions prefers sync values and migrates only the missing keys on conflict", async () => {
  const sync = { filenameTemplate: "{site}.md" };
  const local = { filenameTemplate: "{title}.md", includeThinking: true };
  const chrome = fakeChromeStorage({ sync, local });
  const options = await withChrome(chrome, () => loadOptions());

  assert.equal(options.filenameTemplate, "{site}.md", "sync value must win");
  assert.equal(options.includeThinking, true, "local-only key migrates");
  assert.deepEqual(chrome.storage.sync._data, { filenameTemplate: "{site}.md", includeThinking: true });
  assert.deepEqual(chrome.storage.local._data, { filenameTemplate: "{title}.md" }, "conflicting local key is kept, only migrated keys are removed");
});

test("loadOptions falls back to defaults when storage is unavailable", async () => {
  const chrome = fakeChromeStorage({ fail: true });
  const options = await withChrome(chrome, () => loadOptions());
  assert.deepEqual(options, DEFAULTS);
});
