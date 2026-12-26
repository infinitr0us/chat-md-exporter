# Chat Markdown Exporter

[![CI](https://github.com/infinitr0us/chat-md-exporter/actions/workflows/ci.yml/badge.svg)](https://github.com/infinitr0us/chat-md-exporter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Manifest V3](https://img.shields.io/badge/Manifest-V3-4285F4?logo=googlechrome&logoColor=white)

A Chrome extension that saves the conversation open in the current tab, from ChatGPT, Claude,
Kimi, DeepSeek or Gemini, as a Markdown file or as one self-contained HTML page. It works
entirely in your browser and has no build step.

![The popup: Export Markdown and Export HTML buttons, a status line, and an Options link](https://raw.githubusercontent.com/infinitr0us/chat-md-exporter/main/docs/popup.png)

## What it exports

- **Sites:** ChatGPT (temporary chats too), Claude (incognito chats too), Kimi, DeepSeek and
  Gemini, in Chrome 116 or newer.
- **The whole conversation, also a long one.** The export scrolls through the chat and collects
  every turn in order, including turns the site only renders while they are on screen. It warns
  when it could not reach the end, or when a reply was still being written.
- **Your prompts as you typed them**: their text, line breaks, indentation and Markdown (only
  their headings move below the turn's heading, as in replies, extra blank lines can be dropped,
  and a code fence left open is closed so it cannot swallow later turns).
  **Replies** are converted from the page: headings, lists, tables, code blocks with their
  language, and links, with characters such as `*` or `<div>` escaped so they read as they did on
  the site.
- **Math** as TeX (`$…$` inline, a `$$` block for each display equation), from the source each
  site keeps for its formulas.
- **Reasoning**, if you turn on **Include thinking**: a quote headed **Thinking** in Markdown, a
  collapsible section in HTML. Only reasoning present in the page can be exported, so expand
  collapsed panels first.
- **Images, uploads and generated files.** Images become image links (the HTML export stores the
  images it can read in the file); uploads and files keep their names.
- **The content behind cards**, in full where the card appears: Claude's artifacts (the version
  each reply left) and the files its replies made, ChatGPT's generated files and the places on its
  map widget, and Gemini's Canvas documents.
- **Inline visuals** (charts, diagrams and small apps drawn inside a reply): a labelled
  placeholder in Markdown; in HTML a picture, plus an interactive version where the site keeps the
  visual's code.
- **File names** keep the chat's title in any script, without the characters Chrome or the
  operating system reject. The name pattern is configurable.

## Install

Download `chat-md-exporter-v2-<version>.zip` from the
[latest release](https://github.com/infinitr0us/chat-md-exporter/releases/latest) and unzip it.
Then:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick the unzipped `chat-md-exporter-v2` folder.

To update, replace the files in that folder with the new ones and click the reload icon on the
extension's card. Keeping the same folder keeps your settings: Chrome tells unpacked extensions
apart by their folder.

From source: `npm install`, then `npm run package` writes the runtime files to
`dist/chat-md-exporter-v2/` and the release zip next to it. Loading the repository folder itself
also works.

## Use

Open a conversation, click the extension's icon, and choose **Export Markdown** or
**Export HTML**. The extension's background worker runs the export, so closing the popup does
not stop it; while the popup is open it shows the progress and, at the end, any warnings. By
default Chrome asks where to save the file.

### Markdown

One `.md` file: the title, the conversation's address and the export time, then the
conversation in rounds (`## Round 1`, with `### User` and `### Assistant`). Headings inside a
reply move below those levels, down to level 6 at most. With **Use bold text for round and role
labels** the labels are bold text instead, and the reply's own headings keep their levels (a
reply that uses level-1 headings has all its headings moved down one level, so the chat's
title stays the only level-1 heading).

A formula the site shows without its source is exported as its plain text, and the export says
so. Kimi keeps the TeX source only inside its page's scripts, so right before an export a small
script copies it from the Kimi page onto the formulas (it adds two data attributes to each
formula and changes none of the page's content).

Markdown holds no pictures: an inline visual is `[Visual: title (kind)]`, and an image the page
only has under a temporary `blob:` address is `[image: description]`. The text content behind a
card follows the card's label (and link, where there is one) as a fenced block; a binary file is
named only.

### HTML

One `.html` file that opens in any browser, offline too. Replies are rendered from the same
Markdown with [markdown-it](https://github.com/markdown-it/markdown-it); every formula is drawn as
MathML, converted from its TeX source by [Temml](https://temml.org) (a formula Temml cannot
convert stays as TeX, and the export says so), and the TeX stays in the page. Your prompts
appear as you typed them. The page follows the system's light or dark theme and, when there is
more than one round, has a contents list of the rounds. It has no script of its own, so it also shows in
previews that run no scripts, such as Quick Look on iPhone and iPad. Both libraries ship inside
the extension (`vendor/`) and are added to the tab only for an HTML export.

- **Images** the export can read are stored in the file, so they still show offline and after
  the site's links expire. An image it could not store loads from its original web address,
  as in the conversation; one the page only had under a temporary address stays
  `[image: description]`.
- **Visuals** are pictured during the export: it scrolls to each one, waits for it to draw, and
  crops a screenshot of the tab to it. Keep the tab in view while the popup says it is taking
  pictures. A visual it could not picture stays a labelled box, and the export says why.
- **Interactive versions.** Where the site keeps a visual's code (Claude's visuals, Gemini's
  Canvas apps, and ChatGPT's charts, which are redrawn with Chart.js from their data), a closed
  **Run the interactive version** section under the picture runs it in a sandboxed frame, apart
  from the page and your files. The visual's code does not run, and nothing loads from the web,
  until you open the section (a small loader in the frame waits for that). Then its libraries
  load from the web, unless **Save their libraries in the file for offline reading** is on; that
  option saves what it can, and any library it could not save still loads from the web (the
  page says which).
  - A visual is matched to its code by its title and position (a ChatGPT chart also by its
    message); when the match is not certain, the visual gets no interactive version.
  - Claude's page styles are not part of the conversation data, so a Claude visual is styled
    after them, and a button that would send Claude a message shows the message instead.
  - Parts of an app that need the site itself (asking Gemini something) do not work.
  - ChatGPT's learning modules, connector apps (Excalidraw) and Gemini apps written in React
    stay pictures.
- **Cards** are boxes with their content behind a toggle: a document is rendered, a web page
  artifact can be run like an interactive visual, and a file the export could read can be
  downloaded from the page.

### Limits

- A card whose content could not be read keeps its label (and link, where there is one), and
  the export says why: a Claude file that later commands in the reply may have changed (it is
  named rather than shown in an older version), a file larger than the export reads, a download
  that failed, more than about 2 million characters of text for one card, or more than about
  16 million for all cards together.
- Chrome limits one extension message to 64 MiB, and the file passes from the page to the
  extension's worker and on to the offscreen page that turns it into a download. That bounds
  how large one export can be.
- Only what the page shows can be exported: reasoning in a collapsed panel cannot be read back,
  and a visual that was never drawn gets no picture.

## Options

Open them from the popup's **Options** link (or `chrome://extensions`, then **Details**, then
**Extension options**). They are stored with `chrome.storage.sync`, so they follow your Chrome
profile.

| Option | Default | What it does |
| --- | --- | --- |
| Include thinking / reasoning / tool-call blocks | off | Exports the reasoning shown on the page. |
| Use bold text for round and role labels | off | Markdown export: labels become bold text, so a reply's headings keep their own levels. |
| Filename template | `{site}-{title}-{timestamp}.md` | Tokens `{site}`, `{title}`, `{timestamp}`; HTML exports end in `.html`. |
| HTML export: interactive versions of visuals | on | Adds the **Run the interactive version** sections. |
| Save their libraries in the file for offline reading | off | Larger files whose interactive versions mostly run without the web. Chrome asks to let the extension read `cdn.tailwindcss.com` (used by Gemini's apps); saving the options with this on asks again if that was declined. |
| Always show the Save As dialog | on | Off: files go straight to your Downloads folder. |

## Privacy

The extension reads the conversation in the active tab only when you click an export button,
builds the file in your browser and saves it as a local download. There is no exporter server
and no analytics: nothing about you or your conversations is sent to the developer. Its permissions are `activeTab`, `scripting`, `downloads`, `storage` and
`offscreen`, with no host permissions; the one optional host permission, `cdn.tailwindcss.com`, is
asked for only when you turn on the offline option.

During an export it may read more from the site you are on, with your sign-in, read-only, and
only for the open conversation:

- When the page shows cards (Claude's artifacts and files, ChatGPT's generated files and map
  widgets) or cited sources without their addresses (ChatGPT), it reads the conversation's data
  from the site, after the account lookup the site's own page makes for it (Claude's
  organization, ChatGPT's session token), and downloads ChatGPT's generated files the way their
  cards do. This happens for both formats.
- For an HTML export, it fetches the conversation's images: from the site with your sign-in, or
  from their own address without cookies.
- For interactive versions, it reads Claude's and ChatGPT's conversation data, and Gemini's
  code editor, which the export opens and closes again for each app after the pictures are taken.
- With the offline option, it fetches the libraries from public library CDNs, without cookies.

The pictures of visuals are screenshots of the exporting tab, taken only while the export runs
and that tab is the active one, and kept only in the exported file; an image the page cannot
hand over otherwise is stored the same way.

An exported HTML page runs no script of its own, and opening it loads from the web only the
images it could not store. If it has interactive versions, its Content Security Policy lets their
sandboxed frames run scripts and load libraries; a visual's code and its libraries run only
when you open its section.

## Development

```powershell
npm install      # jsdom for the tests, and the pinned markdown-it and Temml builds
npm test         # the test suite (node --test with jsdom)
npm run check    # manifest, icons, JavaScript syntax, version constants, vendor/ up to date
```

- `npm run package` writes `dist/chat-md-exporter-v2/` and `dist/chat-md-exporter-v2-<version>.zip`,
  named after the version in `manifest.json`; it replaces an existing zip of that version.
- `npm run vendor` copies markdown-it and Temml from `node_modules` into `vendor/`.
- `npm run icons` redraws the icon set from `scripts/generate-icons.js`.
- `npm run scan -- <file>` checks a saved page for account details and tokens before you use it
  as a local test sample.

```
manifest.json, popup.*, options.*, offscreen.*   the extension's pages
src/       the background worker, the scripts injected into the chat tab, the HTML export
vendor/    markdown-it and Temml, as shipped
scripts/   check, package, vendor, icons, scan-leaks
tests/     the test suites; fixtures/ holds synthetic pages in each site's structure
docs/      the popup picture
```

The tests run on synthetic fixtures: invented conversations in each site's page structure, in
the layouts the sites used over time. How the parts fit together, and the rules for changing
them, are in
[CONTRIBUTING.md](https://github.com/infinitr0us/chat-md-exporter/blob/main/CONTRIBUTING.md).

## Contributing

Bug reports and pull requests are welcome; please read
[CONTRIBUTING.md](https://github.com/infinitr0us/chat-md-exporter/blob/main/CONTRIBUTING.md)
first, in particular its one hard rule: never commit real conversation data.

## License

Released under the [MIT License](LICENSE).
