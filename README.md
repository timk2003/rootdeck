<div align="center">
  <img src="./logo.png" width="104" height="104" alt="Rootdeck logo">
  <h1>Rootdeck</h1>
  <p><strong>A private, self-hosted workstation for Claude Code and Codex.</strong></p>
  <p>Run agents on your Ubuntu server. Reattach from SSH, your browser, or your phone.</p>
  <p>
    <a href="https://github.com/timk2003/rootdeck/actions/workflows/ci.yml"><img src="https://github.com/timk2003/rootdeck/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
    <a href="./LICENSE">Apache-2.0</a>
  </p>
  <p><a href="#quick-start">Quick start</a> · <a href="#what-rootdeck-does">Features</a> · <a href="#import-your-existing-memory">Memory import</a> · <a href="#roadmap">Roadmap</a> · <a href="#development">Development</a></p>
</div>

Rootdeck installs the pieces of a remote agent workstation together: a private dashboard, persistent tmux sessions, a management CLI, Git workspaces, workstation telemetry, shared project memory and encrypted backups. It uses the Claude Code and Codex CLIs to run agents on infrastructure you control.

![Rootdeck overview showing workstation load, system health, sessions and provider limits](./docs/assets/dashboard.png)

*Dashboard shown with example data.*

[![Rootdeck in 20 seconds: watch the overview video](./docs/assets/rootdeck-intro.jpg)](https://github.com/timk2003/rootdeck/raw/main/docs/assets/rootdeck-intro.mp4)

*Rootdeck in 20 seconds. Select the image to play the video.*

## What Rootdeck does

| Feature | What you can do |
| --- | --- |
| Agent sessions | Start Claude Code, Codex or a shell. Switch between browser and SSH attachments. See which sessions need input. Resume saved conversations when the agent transcript is available. |
| Projects and Git | Create, clone or register repositories, import private GitHub repositories with a connected account and start sessions in isolated Git worktrees. See branches, local changes, commits and project sessions. |
| Workstation overview | Inspect CPU, memory, disk, host diagnostics, agent limits and recent activity. Review token usage and the estimated API-equivalent cost from local agent logs. |
| Project memory | Share a Hindsight bank between agents, search and edit facts, record decisions, export banks and import existing notes. Disable memory per project. |
| MCP and previews | Manage catalog and custom MCP servers. Share local development ports privately with Tailscale Serve and inspect services and logs. |
| Backups | Configure encrypted restic destinations on local disk, SFTP, Hetzner Storage Box or S3-compatible storage. Schedule runs, verify repositories and restore into a separate directory. |

## Quick start

### Requirements

- Ubuntu 24.04 or 26.04 LTS with systemd on `amd64` or `arm64`.
- At least 4 GiB RAM and 5 GB of free disk space. Allocate more for source trees, containers, indexes and backups. For Hindsight and several concurrent agent sessions, 12 GiB is a practical starting point.
- Outbound HTTPS during installation and agent sign-in. For private browser access, use a tailnet with Tailscale Serve, MagicDNS and HTTPS enabled.
- An account or credentials supported by each agent CLI you plan to use. Hindsight needs its own inference provider or a supported local endpoint.

### Install from source

On the Ubuntu server:

```bash
git clone https://github.com/timk2003/rootdeck.git
cd rootdeck
sudo bash ./install.sh
```

The installer builds the checkout, installs both agents, prompts for a dashboard password and guides you through Tailscale sign-in. Open the private HTTPS address it prints on a device connected to your tailnet. To skip the memory container, use `--skip-memory`. For an SSH tunnel, use `--skip-tailnet` and forward `127.0.0.1:7600`.

### Install a published release

Download `rootdeck-install.sh` and `rootdeck-install.sh.sha256` for the same version from [GitHub Releases](https://github.com/timk2003/rootdeck/releases). On the server, verify the checksum before running the installer:

```bash
sha256sum --strict -c rootdeck-install.sh.sha256
sudo bash rootdeck-install.sh
```

Tagged builds produce a self-contained installer with the project's GitHub release feed configured for updates.

### Start your first session

1. In **Settings**, open the sign-in flow for Claude Code or Codex. Over SSH, run `sudo rootdeck agents login claude-code` or `sudo rootdeck agents login codex`.
2. In **Projects**, choose GitHub, a Git URL, a new repository or an existing folder. The default workspace is `/home/rootdeck/workspace`.
3. In **Sessions**, choose an agent and project. Use a distinct worktree branch when concurrent sessions need separate working files.
4. Reopen the session from the dashboard or attach over SSH with `sudo rootdeck sessions attach <session-id>`.

Running tmux sessions survive a browser disconnect and daemon restart. A host reboot ends the running process, shell variables and unsaved runtime state. An agent can resume the saved conversation if its transcript still exists.

## Import your existing memory

Configure a provider under **Memory → Inference provider**. Install the agent hooks to let Claude Code and Codex recall the same project bank. Open **Memory → Import memories** and choose a source.

| Source | Select |
| --- | --- |
| Claude Code | The local `~/.claude/projects` directory. Rootdeck finds per-project memory files and offers a global preferences destination for general agent instructions. |
| Obsidian | Your vault folder. Markdown notes keep their relative folder paths, including notes with the same name in different folders. |
| Notion | An unzipped **Markdown & CSV** export. Markdown pages are supported. |
| Local documents | A folder or individual Markdown and text files, including `AGENTS.md`, `CLAUDE.md` and exported notes. |

Assign folders to a project or to **General memories**, a workspace-wide Hindsight bank you can search from the Memory page. Review the selected notes before importing. Obsidian attachments, app settings and hidden folders are skipped. Supported text formats are `.md`, `.markdown`, plus `.mdx` and `.txt` for local documents. Each note can be up to 200 KB. Source files are read locally during review. Imported project text goes to Hindsight and its configured inference provider for extraction. Rootdeck flags likely secrets, and you control which content leaves the browser.

Importing the same relative file from the same source into the same bank reuses its document ID. The results distinguish queued notes, skipped files and notes that need another attempt. Moving or renaming a file gives it a new import identity.

## Operations

### AI usage and metrics

Rootdeck indexes local agent logs and shows subscription limit windows when the providers expose them. Missing data, stale windows and inferred session states are labeled in the dashboard. API-equivalent cost is an estimate. Use your provider's account page for billing. Workstation metrics are sampled on Linux.

### Backup and restore

Set up a destination under **Backups**. Store the repository password somewhere outside the server. Initialize the repository, run a backup, verify it, and test restoring a snapshot into a new directory. SFTP requires a verified host key in the workstation account's `known_hosts`.

Backups include a consistent SQLite copy and can include projects and agent transcripts. Rootdeck includes a Hindsight database dump when the configured memory service is running. It reports partial backups when the database dump fails. Agent transcripts are opt-in and can contain sensitive prompts or outputs. See the [restore and migration guide](./docs/guides/restore-and-migration.md) for staging verification and recovery.

### Updates and uninstall

```bash
sudo rootdeck update --check
sudo rootdeck update
sudo rootdeck update --version vX.Y.Z
sudo rootdeck update --rollback
sudo rootdeck repair
sudo rootdeck uninstall
```

For a source installation, run `sudo bash ./install.sh` from the newer checkout. Rootdeck stages each application release separately and checks daemon health during activation. Keep a backup before updating. Update the agent CLIs with `sudo rootdeck agents update`.

Uninstall stops the managed services and preserves projects, agent credentials and state by default. Use `--purge-data` for Rootdeck configuration and state, and `--purge-memory` for the Hindsight volume.

### CLI and paths

| Command | Common operations |
| --- | --- |
| `rootdeck status`, `rootdeck doctor` | Workstation summary and diagnostics |
| `rootdeck agents` | List, set up, sign in and update agent CLIs |
| `rootdeck sessions` | Start, attach, resume, inspect and stop sessions |
| `rootdeck projects` | Find, clone, create, register and manage repositories |
| `rootdeck usage` | Show agent usage and rescan local logs |
| `rootdeck memory` | Set a provider, manage hooks, search, import and export |
| `rootdeck services`, `rootdeck logs`, `rootdeck previews` | Inspect services, logs and private preview sharing |
| `rootdeck backup`, `rootdeck restore` | Configure, initialize, verify and recover encrypted backups |
| `rootdeck auth`, `rootdeck config` | Manage passwords and configuration |

Run `rootdeck <command> --help` for flags. Run management commands as the `rootdeck` workstation user or through `sudo` from the host administrator account.

Configuration lives in `/etc/rootdeck/config.json`, data in `/var/lib/rootdeck`, and agent files and repositories in `/home/rootdeck`. Installed releases are under `/opt/rootdeck/releases`. The [example configuration](./docs/config.example.json) documents the default settings.

For dashboard connectivity, start with `sudo rootdeck doctor`, `sudo tailscale serve status` and `sudo journalctl -u rootdeck -n 100 --no-pager`. For Hindsight startup, check `sudo journalctl -u rootdeck-memory -n 100 --no-pager`.

## Architecture and security

| Layer | Responsibility |
| --- | --- |
| [Dashboard](./apps/dashboard) | Static Next.js export, xterm.js terminals and live events |
| [Daemon](./packages/daemon) | Hono HTTP API, authenticated SSE and WebSocket terminal attachments |
| [Core](./packages/core) | SQLite state, tmux and Git operations, agent adapters, telemetry, Hindsight and restic |
| [CLI](./packages/cli) and [shared contracts](./packages/shared) | Local Unix-socket client, agent hooks, request validation and configuration |
| [Installer](./installer) and [infrastructure](./infrastructure) | Ubuntu provisioning, systemd, release activation and restricted privileged actions |

The daemon listens on `127.0.0.1:7600`. Tailscale Serve provides the private HTTPS entry point. The daemon, agents and browser terminal run as the `rootdeck` OS user. Hindsight runs separately in a container with a persistent database volume and loopback-bound ports.

Rootdeck is designed for one trusted operator. A signed-in user with terminal access can execute commands as the workstation user and read that user's files. Use separate workstations for separate trust boundaries. Review installed repositories, agent hooks and MCP servers before giving them workstation access. See the [security policy](./SECURITY.md) for credential handling and vulnerability reporting.

## Roadmap

Planned work. None of it ships yet, and scope or order can change.

- **More coding agents.** Support agent CLIs beyond Claude Code and Codex.
- **Webhook notifications.** Send session and workstation events to a webhook, for example to [HookTap](https://hooktap.me).
- **More operating systems.** Run Rootdeck on hosts other than Ubuntu.

## Development

Use Node.js 24 and pnpm 10.20.0. Install tmux and restic for integration tests and ShellCheck for installer linting.

```bash
pnpm install --frozen-lockfile
pnpm lint:shell
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium webkit
pnpm test:e2e
```

See [Contributing](./CONTRIBUTING.md) for the local daemon and release workflow, the [Ubuntu checklist](./docs/guides/ubuntu-acceptance.md) for host and provider acceptance, and the [Changelog](./CHANGELOG.md) for release history.

Rootdeck is available under the [Apache License 2.0](./LICENSE).
