const DEFAULTS = window.ChatMarkdownExporterDefaults;

const includeThinking = document.getElementById("opt-include-thinking");
const boldTurnLabels = document.getElementById("opt-bold-turn-labels");
const filenameTemplate = document.getElementById("opt-filename-template");
const saveAs = document.getElementById("opt-save-as");
const savedLabel = document.getElementById("saved");
const templatePreview = document.getElementById("template-preview");

document.getElementById("save").addEventListener("click", save);
document.getElementById("reset").addEventListener("click", () => {
  apply(DEFAULTS);
  save();
});
filenameTemplate.addEventListener("input", updatePreview);

load();

async function load() {
  // Shared loader also migrates pre-0.3 settings from storage.local.
  apply(await window.ChatMarkdownExporterOptions.loadOptions());
}

function apply(values) {
  includeThinking.checked = !!values.includeThinking;
  boldTurnLabels.checked = !!values.boldTurnLabels;
  filenameTemplate.value = values.filenameTemplate || DEFAULTS.filenameTemplate;
  saveAs.checked = values.saveAs !== false;
  updatePreview();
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
  const template = filenameTemplate.value.trim() || DEFAULTS.filenameTemplate;
  await chrome.storage.sync.set({
    includeThinking: includeThinking.checked,
    boldTurnLabels: boldTurnLabels.checked,
    filenameTemplate: template,
    saveAs: saveAs.checked,
  });
  savedLabel.textContent = "Saved.";
  setTimeout(() => {
    savedLabel.textContent = "";
  }, 1500);
}
