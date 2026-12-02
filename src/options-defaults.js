// Single source of truth for option defaults and loading, shared by the options
// page and the content script (injected ahead of it). Keep in sync with the
// storage schema.
(function attachOptionDefaults(root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ChatMarkdownExporterDefaults = api.DEFAULTS;
    root.ChatMarkdownExporterOptions = { loadOptions: api.loadOptions };
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function createOptionDefaults() {
  const DEFAULTS = {
    includeThinking: false,
    boldTurnLabels: false,
    filenameTemplate: "{site}-{title}-{timestamp}.md",
    saveAs: true,
    // HTML export: a "Run the interactive version" section under each visual
    // whose code the site keeps, and whether its libraries are saved in the file.
    interactiveVisuals: true,
    embedVisualLibraries: false,
  };

  // Versions before 0.3 stored options in chrome.storage.local; current versions
  // use chrome.storage.sync so settings roam. Migrate lazily on first read:
  // copy a local value only when the sync key is absent (sync may already carry
  // fresher values from another profile), then remove the migrated local keys.
  async function loadOptions() {
    const keys = Object.keys(DEFAULTS);
    try {
      const [syncStored, localStored] = await Promise.all([
        chrome.storage.sync.get(keys),
        chrome.storage.local.get(keys),
      ]);
      const migrated = {};
      for (const key of keys) {
        if (!(key in syncStored) && key in localStored) {
          migrated[key] = localStored[key];
        }
      }
      const migratedKeys = Object.keys(migrated);
      if (migratedKeys.length > 0) {
        await chrome.storage.sync.set(migrated);
        await chrome.storage.local.remove(migratedKeys);
      }
      return { ...DEFAULTS, ...syncStored, ...migrated };
    } catch (_error) {
      return { ...DEFAULTS };
    }
  }

  return { DEFAULTS, loadOptions };
});
