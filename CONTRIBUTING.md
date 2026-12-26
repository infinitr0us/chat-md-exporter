# Contributing

Thanks for your interest in improving Chat Markdown Exporter! This is a **no-build** Manifest V3
extension: the files you edit are the files that ship, so there is very little ceremony.

## Prerequisites

- **Node.js 22 or newer** (CI runs 22.x and 24.x).
- **Chrome 116 or newer** to load and try the extension.
- No runtime dependencies. The dev dependencies are `jsdom` for the tests and pinned builds of
  markdown-it and Temml, which `npm run vendor` copies into `vendor/` (the extension ships those
  copies).

## Getting started

```bash
git clone https://github.com/infinitr0us/chat-md-exporter.git
cd chat-md-exporter
npm install
```

To try it live:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the repository folder.
3. After each change, click the reload icon on the extension's card.

## Tests and checks

Run both before opening a pull request; CI runs the same commands and also builds the package:

```bash
npm test         # the test suite (node --test with jsdom)
npm run check    # manifest, icons and JS syntax; version constants and version numbers in sync;
                 # vendor/ equal to what npm run vendor makes from the pinned builds
npm run package  # dist/chat-md-exporter-v2/ and the release zip (runtime files only);
                 # it replaces an existing zip of the same version (see Releasing)
npm run vendor   # after changing the pinned markdown-it or Temml version
npm run icons    # only if you change scripts/generate-icons.js
```

Add or update tests for any change in behavior. Unit tests build their pages with the helpers in
`tests/dom-helpers.js`; the integration tests run the extractor on the synthetic pages in
`tests/fixtures/`, which copy each site's page structure (including the layouts the sites
switched to over time) with invented conversations.

## How the extension fits together

- **`popup.html` / `popup.js`**: the two export buttons. They ask the worker to export the active
  tab and show its progress and warnings.
- **`options.html` / `options.js`**: the options page. Defaults live in `src/options-defaults.js`,
  shared with the scripts in the tab.
- **`src/background.js`** (service worker) drives every export: it injects the scripts below
  into the chat tab, runs the export there, takes the screenshots that picture visuals for the
  HTML export, and starts the download. The file becomes a `blob:` address in
  **`offscreen.html` / `offscreen.js`**, because a service worker cannot create one.
- **Injected into the chat tab** (the extension's isolated world), in three groups:
  1. Once per tab: `src/options-defaults.js`, `src/exporter-core.js` (site detection, the
     scrolling collector, page to Markdown, one adapter per site in `SITE_ADAPTERS`), and
     `src/site-content.js` (artifacts, files, map places and
     cited addresses from the sites' conversation data).
  2. Only for an HTML export, once per tab: `vendor/markdown-it/`, `vendor/temml/`,
     `src/html-export.js` (writes the HTML page) and `src/visual-replay.js` (interactive versions
     of visuals, documents, offline libraries).
  3. Every export: `src/content-script.js`, which runs one export in the tab (collect the turns,
     gather card content, images and interactive versions, convert, serialize) and returns the
     file to the worker.
- **Run in the page's own context** (world `MAIN`), because only the page's scripts hold the data:
  `src/page-math-sources.js` copies Kimi's formula sources onto the formulas before each export,
  and a reader in `src/background.js` takes a Gemini Canvas app's code from its editor.

### Version constants

An open tab keeps the scripts injected into it, so each group carries a version, and a copy that
an older build left in a tab is replaced on the next export:

| Constant | File | Must match |
| --- | --- | --- |
| `CORE_VERSION` | `src/exporter-core.js` | `EXPECTED_CORE_VERSION` in `src/background.js` |
| `SITE_CONTENT_VERSION` | `src/site-content.js` | `EXPECTED_SITE_CONTENT_VERSION` |
| `HTML_EXPORT_VERSION` | `src/html-export.js` | `EXPECTED_HTML_EXPORT_VERSION` |
| `REPLAY_VERSION` | `src/visual-replay.js` | `EXPECTED_REPLAY_VERSION` |
| `CONTENT_VERSION` | `src/content-script.js` | the value pinned in `tests/content-script.test.js` |

When you change one of these files, raise its number (and its counterpart) once for each build
that leaves your machine, test builds included. A change to `src/options-defaults.js` needs a
`CORE_VERSION` bump (it loads with the core group), and a change to `vendor/` needs an
`HTML_EXPORT_VERSION` bump. `npm run check` verifies that the first four pairs match and
`npm test` checks `CONTENT_VERSION`; neither can tell whether a bump was forgotten.

### Keep the Markdown output stable

People keep these exports as notes, so a change must not alter the Markdown of conversations it
is not meant to change. Cover the case you change with a test, and say in the pull request if the
output of existing conversations changes on purpose.

### The scroll collector

`collectVirtualizedConversation` in `src/exporter-core.js` scrolls through chats whose turns the
site only renders while they are on screen. A few rules keep it correct; please do not loosen
them without running `tests/collector.test.js`:

- `listTurns` (one per site adapter) runs on every scroll pass, so keep it linear in the size of
  the page.
- A turn recognized only by its text is reused only when its neighbours prove its position, so
  identical repeated messages stay distinct.
- The final order is a topological sort over the neighbours actually observed.

## Never commit real conversation data

The bundled fixtures are **synthetic**. Do not replace them with saved copies of your own
ChatGPT, Claude, Kimi, DeepSeek or Gemini conversations: that content would be published in the
repository and its history. The same holds for a site's conversation data (the JSON the export
reads for artifacts and files): write synthetic data in its shape instead.

To test against a **real** Claude transcript locally, save one whose replies use headings (any
`.html` name) into `_examples/claude/`. The `_examples/` folder is git-ignored, and the test that uses it skips
when no capture is present.

A saved "Webpage, Complete" page holds much more than the conversation: the titles of your other
chats, your account name, email and avatar, and sometimes **live session tokens**. Scan any
capture before working with it:

```bash
npm run scan -- "_examples/kimi/Kimi.html"
```

Email addresses (apart from a few example and service domains), JWT-shaped tokens and Google
avatar addresses set the exit code; the sidebar titles and identity elements it lists need a
look by hand. The scan does not catch everything: other kinds of tokens and avatar hosts pass
it, and ChatGPT's page state also carries your account name, account and user ids, your IP
address and the titles of your other chats next to their ids, so search the capture for those
yourself.

Save captures as **Webpage, Complete**. "Webpage, HTML only" stores the page as the server first
sent it, before the conversation loaded, so it contains no messages.

## Coding conventions

- Keep the extension free of runtime dependencies and the setup free of a build step.
- Match the surrounding style (2-space indent, the existing naming and comment density).
- Prefer small, focused changes with tests.
- In docs and UI text, avoid em-dashes: use a comma, a colon, parentheses or a second sentence.

## Pull requests

1. Branch off `main`.
2. Make your change with tests; `npm test` and `npm run check` must pass.
3. Open a pull request that describes the change and the behavior it affects. CI must be green
   before merge.

## Releasing (maintainers)

1. Raise the version in `manifest.json`, `package.json` and `package-lock.json` (`npm run check`
   compares them), and any version constant above that is due.
2. `npm run package`. It names the zip after the manifest version and replaces an existing zip of
   that version, so do not run it on a branch whose version is not raised yet (or restore the
   released zip afterwards with
   `gh release download v<version> --pattern "*.zip" --dir dist --clobber`).
3. Tag `v<version>`, push, and attach the zip to a GitHub release.
4. If the popup changed, update `docs/popup.png`.

## Reporting bugs

Open an issue with the site (ChatGPT, Claude, Kimi, DeepSeek or Gemini), your Chrome version and
the steps to reproduce. For extraction problems, describe the conversation's shape (long,
code blocks, math, images, thinking, artifacts, visuals) **without** pasting private
conversation content.
