# Security policy

Report suspected vulnerabilities through [GitHub private vulnerability reporting](https://github.com/timk2003/rootdeck/security/advisories/new). Include the affected release, configuration, expected behavior and impact. Keep real credentials, customer data and terminal transcripts out of issue reports.

Security fixes target the latest published release and the default branch. The [release notes](https://github.com/timk2003/rootdeck/releases) identify fixed versions.

## Boundaries

- The HTTP listener is limited to loopback by default. Tailscale Serve adds a tailnet HTTPS entry point. The workstation password and optional tailnet login allowlist remain in effect.
- Browser mutations require same-origin checks and a session-bound CSRF token. Terminal upgrades additionally require an origin check and a short-lived, single-use ticket. Dashboard sign-out or a password change revokes terminal authorization.
- The local Unix socket is restricted to the workstation user. All processes running as that user share the same trust boundary.
- The daemon runs without root privileges. Its sudo helper permits a fixed set of service, backup timer, memory dump and preview actions. Agent programs retain their own permission and sandbox defaults.
- Secret files in the state directory are readable by the workstation user and root. Keep the workstation home, state and socket directories private. Repository password and provider configuration must be recovered separately after moving to a new host.
- The installer uses third-party package repositories and Docker images. Review release assets, manage OS security updates and apply trusted Rootdeck updates on the host.

The workstation account can access its repositories, agent credentials, tool configuration and backups. Treat code and MCP integrations executed under that account accordingly.
