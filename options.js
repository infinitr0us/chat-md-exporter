const DEFAULTS = window.ChatMarkdownExporterDefaults;
// The one library host the offline option needs a permission for: it sends no
// CORS header, so the worker cannot read it otherwise (src/background.js).
const LIBRARY_ORIGINS = ["https://cdn.tailwindcss.com/*"];

const includeThinking = document.getElementById("opt-include-thinking");
const boldTurnLabels = document.getElementById("opt-bold-turn-labels");
const filenameTemplate = document.getElementById("opt-filename-template");
const interactiveVisuals = document.getElementById("opt-interactive-visuals");
const embedVisualLibraries = document.getElementById("opt-embed-visual-libraries");
const saveAs = document.getElementById("opt-save-as");
const savedLabel = document.getElementById("saved");
const templatePreview = document.getElementById("template-preview");

document.getElementById("save").addEventListener("click", save);
document.getElementById("reset").addEventListener("click", () => {
  apply(DEFAULTS);
  save();
});
filenameTemplate.addEventListener("input", updatePreview);
interactiveVisuals.addEventListener("change", updateDependentOptions);
// Asked right on the click, which Chrome requires; the option works without
// it, but Gemini's apps then keep loading Tailwind from the web.
embedVisualLibraries.addEventListener("change", () => {
  if (embedVisualLibraries.checked && chrome.permissions && chrome.permissions.request) {
    chrome.permissions.request({ origins: LIBRARY_ORIGINS }).catch(() => {});
  }
});

load();

async function load() {
  // Shared loader also migrates pre-0.3 settings from storage.local.
  apply(await window.ChatMarkdownExporterOptions.loadOptions());
}

function apply(values) {
  includeThinking.checked = !!values.includeThinking;
  boldTurnLabels.checked = !!values.boldTurnLabels;
  filenameTemplate.value = values.filenameTemplate || DEFAULTS.filenameTemplate;
  interactiveVisuals.checked = values.interactiveVisuals !== false;
  embedVisualLibraries.checked = values.embedVisualLibraries === true;
  saveAs.checked = values.saveAs !== false;
  updatePreview();
  updateDependentOptions();
}

function updateDependentOptions() {
  embedVisualLibraries.disabled = !interactiveVisuals.checked;
}

function updatePreview() {
  // Show exactly what createFilename produces so a template that sanitizes down
  // to the fallback is visible instead of silently ignored on export.
  const template = filenameTemplate.value.trim() || DEFAULTS.filenameTemplate;
  const example = window.ChatMarkdownExporter.createFilename(
    "My conversation",
    "chatgpt",
    new Date(),
    template,
  );
  templatePreview.textContent = `Example: ${example}`;
}

async function save() {
  // Asked again on Save: the setting syncs to other computers, a permission
  // does not (and the first request may have been dismissed).
  if (embedVisualLibraries.checked && !embedVisualLibraries.disabled && chrome.permissions && chrome.permissions.request) {
    chrome.permissions.request({ origins: LIBRARY_ORIGINS }).catch(() => {});
  }
  const template = filenameTemplate.value.trim() || DEFAULTS.filenameTemplate;
  await chrome.storage.sync.set({
    includeThinking: includeThinking.checked,
    boldTurnLabels: boldTurnLabels.checked,
    filenameTemplate: template,
    interactiveVisuals: interactiveVisuals.checked,
    embedVisualLibraries: embedVisualLibraries.checked,
    saveAs: saveAs.checked,
  });
  savedLabel.textContent = "Saved.";
  setTimeout(() => {
    savedLabel.textContent = "";
  }, 1500);
}
