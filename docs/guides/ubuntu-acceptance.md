# Ubuntu acceptance

1. Boot a fresh Ubuntu 24.04 or 26.04 VM with systemd. Run `sudo bash tests/installer/lifecycle.sh` for the unattended core lifecycle. This installs packages and removes Rootdeck when it finishes.
2. On another clean VM, run `sudo bash install.sh` with Tailscale and memory enabled. Complete tailnet enrollment and HTTPS setup. From a separate tailnet client, sign in and open the dashboard. Verify the dashboard is unavailable from outside the tailnet.
3. Sign in to Claude Code and Codex with test accounts. Open two sessions with separate worktrees, submit messages, detach the browser and reconnect. Verify the agent's own resume on both clients after an actual host reboot. Compare persisted conversation IDs with the agent's transcript files.
4. Choose an inference provider and install the Hindsight hooks. Add a project decision from one agent and retrieve it from the other. Inspect the same bank in the dashboard. Back up the database, restore it into an isolated Hindsight deployment and verify the saved decision.
5. Test a local and an off-host restic destination, confirm the timer fires, then restore a snapshot into a fresh directory. Confirm the restored files, SQLite database and opt-in transcripts. Verify that credential files are absent.
6. Test the GitHub release asset on a clean machine. Apply another release, verify projects, credentials and configuration, and roll back. Uninstall with the default flags and inspect the preserved data.
7. Repeat the main session flow on an actual iPhone using the mobile keyboard and terminal controls.
