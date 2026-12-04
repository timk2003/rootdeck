# Contributing to Rootdeck

Use Node.js 24 and pnpm 10.20.0. Install tmux and restic for the terminal and restore integration tests, and ShellCheck for installer linting. Linux is the target for systemd, Tailscale Serve and full system metrics.

```bash
pnpm install --frozen-lockfile
pnpm lint:shell
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium webkit
pnpm test:e2e
```

The Playwright tests launch an independent daemon, SQLite database and tmux socket. They exercise the static export in desktop Chromium and an iPhone-sized WebKit browser. An actual iPhone is required to verify hardware keyboards, software keyboards and Home Screen behavior.

For manual development, build the dashboard, then run `pnpm dev:daemon`. This opens loopback port 7600 and keeps state under `.dev` in the checkout.

Run `sudo bash tests/installer/lifecycle.sh` only in a disposable Ubuntu VM. The script installs dependencies, initializes Rootdeck, verifies an encrypted restore, reinstalls, switches releases, rolls back and uninstalls. Real Tailscale enrollment, account OAuth and provider-backed Hindsight checks require test accounts. Reproduce the final acceptance sequence with the [Ubuntu checklist](docs/guides/ubuntu-acceptance.md).

## Commits and pull requests

Keep each commit focused on one change. Use a short imperative subject, for example `Add Obsidian vault import`. Use the body to explain decisions and verification that a reviewer needs. Rootdeck uses the commit's author field for attribution and keeps generated co-author trailers out of commit messages.

For changes to the API, terminal or privileged operations, include verification appropriate to the affected entry point. Keep credentials, private data and real terminal transcripts out of patches and issue reports.

## Releases

Rootdeck uses semantic versioning. Use a minor version for backward-compatible features and a patch for fixes. Keep the workspace package versions, `VERSION` in `packages/shared/src/brand.ts`, and the changelog aligned. Tag the exact verified commit as `vMAJOR.MINOR.PATCH`.

Run `pnpm release` to build a standalone local installer. Set `ROOTDECK_RELEASE_REPO` to your GitHub repository to include its update feed in the asset. The tag workflow verifies the project and builds a draft GitHub release. Review its assets and acceptance results before publishing.
