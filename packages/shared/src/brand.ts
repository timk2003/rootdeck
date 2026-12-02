/**
 * Central branding. The final product name has not been chosen; every
 * user-visible name, path and identifier derives from this object so a
 * rename touches this file, installer/lib/brand.sh and docs only.
 */
export const BRAND = {
  name: "Rootdeck",
  slug: "rootdeck",
  cli: "rootdeck",
  tagline: "One command. Your infrastructure. Your agents. Your memory.",
  paths: {
    prefix: "/opt/rootdeck",
    etc: "/etc/rootdeck",
    state: "/var/lib/rootdeck",
    log: "/var/log/rootdeck",
    run: "/run/rootdeck",
  },
  env: {
    config: "ROOTDECK_CONFIG",
    stateDir: "ROOTDECK_STATE_DIR",
    socket: "ROOTDECK_SOCKET",
  },
  memoryBankPrefix: "rootdeck",
} as const;

export type Brand = typeof BRAND;
