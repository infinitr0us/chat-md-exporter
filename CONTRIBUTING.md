# Contributing

Thanks for your interest in improving Chat Markdown Exporter! This is a small,
**no-build** Manifest V3 extension: the files you edit are the files that ship, so
there's very little ceremony.

## Prerequisites

- **Node.js 20+** (CI runs 20.x and 22.x)
- **Chrome 116+** for loading and manually testing the extension
- No runtime dependencies; the dev dependencies are `jsdom` for the tests and the pinned
  markdown-it and Temml builds that `npm run vendor` copies into `vendor/`.

## Getting started

```bash
git clone https://github.com/infinitr0us/chat-md-exporter.git
cd chat-md-exporter
npm install        # pulls jsdom for the integration test
```

Load the extension to try it live:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the repository folder.
3. Reload the extension from that page after each change (or use the reload icon).

## Tests and checks

Please run both before opening a pull request; CI runs the same commands:

```bash
npm test       # full suite via jsdom (node --test)
npm run check  # validates manifest, icons, and JS syntax
npm run icons  # regenerates the PNG icon set (only if you change the generator)
npm run package # builds dist/chat-md-exporter-v2/ + the release zip (runtime files only)
```

Add or update tests for any behavior change. Unit tests build DOM fixtures
programmatically with the helpers in `tests/dom-helpers.js`; the integration tests
exercise the extractor against realistic per-site DOMs in `tests/fixtures/`
(ChatGPT, Claude, Kimi, DeepSeek, and Gemini samples).

## ⚠️ Never commit real conversation data

The bundled fixtures are **synthetic**. Do not replace them with saved copies of your
own ChatGPT, Claude, Kimi, DeepSeek, or Gemini conversations. That content would be published in the repo and
its git history. The same holds for a site's conversation data (the JSON the export reads for
artifacts and files): write synthetic data in its shape instead.

To test against a **real** Claude transcript locally, save it (any `.html` name) into
`_examples/claude/`. The `_examples/` directory is git-ignored, and the corresponding
integration test skips automatically when no capture is present.

Saved "Webpage, Complete" captures leak more than the conversation: sidebar history
titles, your account name/email/avatar, and sometimes **live session tokens** in
serialized state. Before working with any capture, scan it:

```bash
npm run scan -- "_examples/kimi/Kimi.html"
```

The raw sweeps (emails, bearer tokens, avatar URLs) gate the exit code; the DOM
sections list sidebar titles and identity elements for manual review.

The scan does not catch everything. ChatGPT's embedded page state also carries your
account name, account and user ids, your IP address, and the titles of your other chats
(next to their conversation ids), none of which the scan reports; search the capture for
them by hand.

Save captures as **Webpage, Complete**. "Webpage, HTML only" stores the page as the
server first sent it, before the conversation loaded, so it contains no messages.

## Coding conventions

- Keep the extension **dependency-free at runtime** and preserve the no-build setup.
- Match the surrounding style (2-space indent, existing naming and comment density).
- Prefer small, focused changes; keep extraction logic in `src/exporter-core.js`
  well covered by tests.

## Pull requests

1. Branch off `main`.
2. Make your change with tests, and ensure `npm test` and `npm run check` pass.
3. Open a PR describing the change and the behavior it affects. CI must be green before merge.

## Reporting bugs

Open an issue with the site (ChatGPT, Claude, Kimi, DeepSeek, or Gemini), Chrome version, and steps to reproduce.
For extraction problems, describe the conversation shape (long/virtualized, code blocks,
math, images, thinking blocks, artifacts), **without** pasting private conversation content.
