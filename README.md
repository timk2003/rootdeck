# Rootdeck — Your server. Your agents. Your workspace.

Rootdeck turns an Ubuntu server into a private workstation for Claude Code and Codex. Start an agent in a repository, switch between SSH and your browser, and pick up the same tmux session from your phone. The dashboard also brings together Git state, machine metrics, agent usage, project memory and backups.

## Quick start

Run this from a Rootdeck source checkout on the Ubuntu server:

```bash
sudo bash ./install.sh
```

The installer builds the checkout, installs both agents, prompts for a dashboard password, and guides you through Tailscale sign-in. Enable MagicDNS and HTTPS in your tailnet if Tailscale prompts for them. Open the private HTTPS address printed by the installer from a device connected to that tailnet.

Tagged GitHub builds produce a self-contained `rootdeck-install.sh` asset and its SHA-256 checksum. Once the release is published, download both from **Releases**, verify the checksum and run `sudo bash rootdeck-install.sh`. A source installation works directly from the checkout. The release asset also registers its GitHub repository as the update source.

### Requirements

- Ubuntu 24.04 or 26.04 LTS with systemd, on amd64 or arm64.
- At least 4 GiB of RAM and 5 GB of free disk space for installation. Allow additional space for repositories, container images, memory indexes and backups. For Hindsight and several active sessions, 12 GiB is a practical starting point.
- Outbound HTTPS during installation and for agent authentication and inference. Tailscale requires a tailnet with a device policy that grants access to the workstation.
- A Claude account with Claude Code access and a ChatGPT account with Codex access, or a separately configured provider supported by each CLI.

### Connect agents and start work

1. Open **Settings** and use **Open account sign-in** for each installed agent. The same official sign-in flows are available over SSH with `sudo rootdeck agents login claude-code` and `sudo rootdeck agents login codex`. Codex device authorization may need to be enabled in the account's security settings.
2. Open **Projects** to create, clone or register a Git repository. The default workspace is `/home/rootdeck/workspace`. For private Git remotes, configure credentials as the workstation user.
3. Open **Sessions**, select an agent and project, and start a session. Pick an isolated Git worktree and a distinct branch for each concurrent checkout that needs its own files. Review Codex hooks with `/hooks` before trusting them.
4. Return to the Sessions list to reattach. Sessions with a saved conversation ID can be resumed if the corresponding agent transcript is still present.

Running tmux processes survive browser detaches and daemon restarts. A host reboot ends those processes. Rootdeck keeps the session record and can ask the agent to resume its stored conversation. The process, shell variables and unsaved runtime state end with the host's session.

## Architecture

| Layer | Responsibility |
| --- | --- |
| `apps/dashboard` | Static Next.js export with xterm.js, responsive controls and live SSE data. |
| `packages/daemon` | Hono API, dashboard hosting, authenticated WebSocket attachments and system event streams. |
| `packages/core` | SQLite state, tmux, Git, agent status and usage indexing, metrics, Hindsight and restic. |
| `packages/cli` | Management commands through the workstation user's Unix socket and local agent hooks. |
| `packages/shared` | Data contracts and configuration validation. |
| `installer`, `infrastructure` | Ubuntu provisioning, systemd units, restricted privileged helper and release lifecycle. |

The daemon listens on `127.0.0.1:7600`. Tailscale Serve provides the private HTTPS entry point. The daemon, coding agents and browser terminal run as the `rootdeck` OS user. Hindsight runs as a separate container with a persistent database volume and loopback-bound ports.

## Configuration

Rootdeck stores configuration in `/etc/rootdeck/config.json`, data in `/var/lib/rootdeck` and agent files in `/home/rootdeck`. Installed releases are under `/opt/rootdeck/releases`. The [example configuration](docs/config.example.json) shows the default paths and commonly adjusted settings.

Use **Settings** or `sudo rootdeck config get` and `sudo rootdeck config set section.key value`. Systemd restarts apply settings that are read at daemon startup, such as the metrics interval and auth lifetimes. To run without Tailscale for an SSH tunnel or isolated development, use `--skip-tailnet` and forward loopback over SSH.

```bash
ssh -N -L 7600:127.0.0.1:7600 ubuntu@your-server
```

### Hindsight memory

Choose a provider under **Memory**, then install the Hindsight Coding Agents hooks. Claude Code and Codex use the same project bank. The dashboard can search and correct facts, record decisions, view jobs and export banks. Per-project opt-out is available in Projects.

Hindsight needs a separately configured inference provider. You can use a hosted provider or an OpenAI-compatible endpoint reachable from the container. A coding-agent subscription is sufficient for its supported CLI login flow. Hindsight and its provider have separate requirements. To omit the container stack during installation, pass `--skip-memory`.

### Usage data

Rootdeck indexes local agent logs and reports subscription windows when the installed agent records them. Missing or stale windows appear as such. API-equivalent costs use model pricing and are estimates. Your provider's usage page is authoritative for billing and entitlements.

## CLI reference

Prefix commands with `sudo` from your administrator account or run them as the workstation user with `sudo -iu rootdeck`. Commands that change installed releases require a host administrator.

| Command | Common operations |
| --- | --- |
| `rootdeck status`, `rootdeck doctor` | Workstation summary and diagnostics |
| `rootdeck agents` | `list`, `setup`, `login`, `update` |
| `rootdeck sessions` | `list`, `new`, `attach`, `resume`, `output`, `send`, `rename`, `stop` |
| `rootdeck projects` | `list`, `add`, `clone`, `create`, `discover`, `memory`, `remove` |
| `rootdeck usage` | `show`, `rescan` |
| `rootdeck memory` | `status`, `provider`, `install-hooks`, `sync`, `search`, `import`, `export` |
| `rootdeck services`, `rootdeck logs` | Service status, controls and journal |
| `rootdeck previews` | List, share and unshare private development ports |
| `rootdeck backup`, `rootdeck restore` | Configure repositories, initialize, back up, verify and restore |
| `rootdeck auth`, `rootdeck config` | Password and configuration management |

Run `rootdeck <command> --help` for arguments and options.

## Backup and restore

Set up a local disk, SFTP, Hetzner Storage Box or S3-compatible restic destination in **Backups**. Store the repository password somewhere outside the server. Initialize the repository, run a backup, check it, then restore a snapshot into a new directory. SFTP requires a verified host key in the workstation account's `known_hosts`.

Backups include projects and a consistent SQLite copy. A configured Hindsight instance adds a database dump when it is running. Rootdeck reports partial backups when a configured memory stack could not be dumped. Agent transcripts are opt-in because prompts and outputs can carry sensitive data. Known credential files and keys are excluded. Review arbitrary files within projects before placing private material in a backup.

See the [restore and migration guide](docs/guides/restore-and-migration.md) for staging verification, data placement and Hindsight recovery.

## Update and uninstall

```bash
sudo rootdeck update --check
sudo rootdeck update
sudo rootdeck update --version v0.1.0
sudo rootdeck update --rollback
sudo rootdeck repair
sudo rootdeck uninstall
```

For a source installation, run `sudo bash ./install.sh` from the newer checkout. The installer builds a separate release and switches the active symlink. An HTTP health check guards activation. Keep a backup before updating, especially before database format changes. Update the agent CLIs separately with `sudo rootdeck agents update`.

Uninstall stops Rootdeck and its managed memory container and removes the application. It preserves projects, agent credentials and state by default. Use `--purge-data` for Rootdeck configuration and state, and `--purge-memory` for the Hindsight volume.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Dashboard unreachable | Run `sudo rootdeck doctor`, `sudo tailscale serve status` and `sudo journalctl -u rootdeck -n 100 --no-pager`. Verify HTTPS and access policy on your tailnet. |
| Dashboard still requests setup | Run `sudo rootdeck auth set-password`. |
| Browser terminal closes | Reopen the session or check whether it has ended. Confirm that Tailscale passes WebSocket upgrades and that the browser terminal is enabled. |
| New agent status or quotas unavailable | Run `sudo rootdeck agents list`, approve official hooks if prompted, and check the local provider session. |
| Hindsight unavailable | Configure a provider, then run `sudo journalctl -u rootdeck-memory -n 100 --no-pager`. |
| Preview cannot be shared | Bind your dev server to workstation loopback. Verify the app appears in Infrastructure and that Tailscale Serve permits the preview port. |

## Security model

Rootdeck is a single-operator workstation. An authenticated browser user with terminal access can execute commands as the workstation user and read that user's files. Isolate other operators in separate workstations. Keep Tailscale access narrow and install only trusted MCP integrations and repositories. The installer grants no Docker group membership to the workstation user. Privileged actions are limited to specific operations on the host.

See [SECURITY.md](SECURITY.md) for trust boundaries, credential handling and vulnerability reporting.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development commands, browser tests and disposable Ubuntu lifecycle test. Rootdeck is licensed under [Apache-2.0](LICENSE).
