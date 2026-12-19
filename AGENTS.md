# Notes for coding agents

Rules for AI coding agents working on this repository. [CONTRIBUTING.md](CONTRIBUTING.md) has
the details: how the extension fits together, the version constants, the collector's rules.
Read it before changing code.

- **No build step, no runtime dependencies.** The files in the repository are the files that
  ship. `vendor/` holds pinned markdown-it and Temml builds; update them only with
  `npm run vendor`.
- **Before you finish:** `npm test` and `npm run check` pass.
- **Keep the Markdown output stable.** A change must not alter the Markdown of conversations it is
  not meant to affect. Cover every behavior change with a test.
- **Raise the version constant** of each injected file you change (`CORE_VERSION`,
  `SITE_CONTENT_VERSION`, `HTML_EXPORT_VERSION`, `REPLAY_VERSION`, `CONTENT_VERSION`, with their
  counterparts; table in CONTRIBUTING.md), once per build that leaves the machine.
- **Never commit real conversation data**: no saved pages, exports or site JSON from real
  accounts; fixtures are synthetic. `_examples/`, `updates/`, `dev/` and `dist/` are git-ignored
  local folders: never force-add them, and do not quote their conversations in commits, issues
  or pull requests.
- **`npm run package` replaces** `dist/chat-md-exporter-v2-<manifest version>.zip`. Do not run it
  where that zip is a release you need to keep.
- **Docs and UI text:** no em-dashes.
- **Local maintainer notes:** if `dev/README.md` exists (git-ignored, so not in every checkout),
  read it before changing extraction code or preparing a release. It lists the regression checks
  to run against private captures.
