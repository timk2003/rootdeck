export const VERSION = "0.2.0";

export const BRAND = {
  name: "Rootdeck",
  slug: "rootdeck",
  cli: "rootdeck",
  tagline: "Your server. Your agents. Your workspace.",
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
