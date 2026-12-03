import { z } from "zod";

/** Safe identifiers: used in file names, tmux targets, systemd units. */
export const SafeId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, "invalid identifier");
/** Git ref names we accept from the UI (subset of git-check-ref-format). */
export const BranchName = z
  .string()
  .min(1)
  .max(200)
  .regex(/^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._\/-]+(?<!\.lock)(?<!\/)(?<!\.)$/, "invalid branch name");

export const AgentSettings = z.object({
  enabled: z.boolean().default(true),
  /** Monthly subscription price the user pays; used only for savings estimates. */
  subscriptionMonthlyUsd: z.number().nonnegative().nullable().default(null),
  planLabel: z.string().max(60).nullable().default(null),
  defaultModel: z.string().max(100).nullable().default(null),
  extraArgs: z.array(z.string().max(200)).max(20).default([]),
});

export const BackupDestinationSchema = z.object({
  id: SafeId,
  name: z.string().min(1).max(80),
  kind: z.enum(["hetzner-storagebox", "sftp", "s3", "local"]),
  repository: z.string().min(1).max(500),
  enabled: z.boolean().default(true),
  schedule: z.string().max(100).default("*-*-* 03:30:00"),
  retention: z
    .object({ daily: z.number().int().min(0).max(365), weekly: z.number().int().min(0).max(260), monthly: z.number().int().min(0).max(120) })
    .default({ daily: 7, weekly: 4, monthly: 6 }),
});

export const ConfigSchema = z.object({
  version: z.literal(1).default(1),
  user: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/).default("dev"),
  home: z.string().default("/home/dev"),
  workspaceRoots: z.array(z.string()).default(["/home/dev/workspace"]),
  daemon: z
    .object({
      listen: z.string().default("127.0.0.1"),
      port: z.number().int().min(1024).max(65535).default(7600),
      socket: z.string().default("/run/rootdeck/rootdeck.sock"),
      publicOrigin: z.string().nullable().default(null),
    })
    .default({ listen: "127.0.0.1", port: 7600, socket: "/run/rootdeck/rootdeck.sock", publicOrigin: null }),
  auth: z
    .object({
      sessionTtlHours: z.number().int().min(1).max(24 * 90).default(24 * 7),
      elevationMinutes: z.number().int().min(1).max(240).default(15),
      /** If non-empty, requests via Tailscale Serve must come from one of these logins (in addition to password auth). */
      allowedTailscaleLogins: z.array(z.string().max(200)).default([]),
      terminalEnabled: z.boolean().default(true),
    })
    .default({ sessionTtlHours: 168, elevationMinutes: 15, allowedTailscaleLogins: [], terminalEnabled: true }),
  agents: z.record(z.string(), AgentSettings).default({}),
  memory: z
    .object({
      enabled: z.boolean().default(true),
      apiUrl: z.string().default("http://127.0.0.1:8888"),
      uiUrl: z.string().default("http://127.0.0.1:9999"),
      /** Paths whose sessions must never be retained (prefix match). */
      excludePaths: z.array(z.string()).default([]),
    })
    .default({ enabled: true, apiUrl: "http://127.0.0.1:8888", uiUrl: "http://127.0.0.1:9999", excludePaths: [] }),
  usage: z
    .object({
      alertThresholds: z.array(z.number().min(1).max(100)).default([80, 95]),
      retentionDays: z.number().int().min(7).max(3650).default(400),
      /**
       * User-supplied API prices (USD per million tokens) keyed by model id.
       * Used for models without a built-in, sourced price (e.g. OpenAI models)
       * or to override a built-in price. Shown as "user-supplied" in the UI.
       */
      pricingOverrides: z
        .record(
          z.string().max(100),
          z.object({
            input: z.number().nonnegative(),
            output: z.number().nonnegative(),
            cacheRead: z.number().nonnegative(),
            cacheWrite5m: z.number().nonnegative().default(0),
            cacheWrite1h: z.number().nonnegative().default(0),
          }),
        )
        .default({}),
    })
    .default({ alertThresholds: [80, 95], retentionDays: 400, pricingOverrides: {} }),
  metrics: z
    .object({
      intervalSeconds: z.number().int().min(5).max(300).default(15),
      retentionHours: z.number().int().min(1).max(24 * 90).default(24 * 7),
    })
    .default({ intervalSeconds: 15, retentionHours: 168 }),
  notifications: z
    .object({
      webhookUrl: z.string().url().nullable().default(null),
      diskFreePercentWarning: z.number().min(1).max(50).default(10),
      muted: z.array(z.string()).default([]),
    })
    .default({ webhookUrl: null, diskFreePercentWarning: 10, muted: [] }),
  github: z
    .object({
      /** Client id of the user's own GitHub OAuth App (device flow enabled). Not a secret. */
      clientId: z.string().regex(/^[\w.-]{1,100}$/).nullable().default(null),
    })
    .default({ clientId: null }),
  updates: z
    .object({
      channel: z.enum(["stable", "experimental"]).default("stable"),
      checkUrl: z.string().nullable().default(null),
    })
    .default({ channel: "stable", checkUrl: null }),
  backup: z
    .object({
      destinations: z.array(BackupDestinationSchema).default([]),
      includeProjects: z.boolean().default(true),
      includeAgentContexts: z.boolean().default(false),
      extraPaths: z.array(z.string()).default([]),
      excludes: z
        .array(z.string())
        .default(["node_modules", ".venv", "venv", "__pycache__", ".next", "dist", "build", "target", ".gradle", ".dart_tool", ".cache", "*.tmp", ".turbo"]),
    })
    .default({
      destinations: [],
      includeProjects: true,
      includeAgentContexts: false,
      extraPaths: [],
      excludes: ["node_modules", ".venv", "venv", "__pycache__", ".next", "dist", "build", "target", ".gradle", ".dart_tool", ".cache", "*.tmp", ".turbo"],
    }),
});
export type Config = z.infer<typeof ConfigSchema>;

// ---------- API inputs ----------
export const CreateSessionInput = z.object({
  agent: z.enum(["claude-code", "codex", "shell"]),
  projectId: z.string().uuid().nullable().default(null),
  cwd: z.string().max(4096).nullable().default(null),
  branch: BranchName.nullable().default(null),
  /** If set, create (or reuse) a git worktree for the branch for agent isolation. */
  worktree: z.boolean().default(false),
  name: z.string().min(1).max(60).regex(/^[\w .:-]+$/).nullable().default(null),
  model: z.string().max(100).regex(/^[\w.:\-\[\]]+$/).nullable().default(null),
  resumeAgentSessionId: z.string().max(200).regex(/^[\w-]+$/).nullable().default(null),
});
export type CreateSessionInput = z.infer<typeof CreateSessionInput>;

export const RenameSessionInput = z.object({ name: z.string().min(1).max(60).regex(/^[\w .:-]+$/) });
export const SendKeysInput = z.object({
  /** Literal text to type into the session (no key-name interpretation). */
  text: z.string().max(4000),
  enter: z.boolean().default(true),
});

export const RegisterProjectInput = z.object({ path: z.string().min(1).max(4096), name: z.string().min(1).max(100).optional() });
export const CloneProjectInput = z.object({
  url: z
    .string()
    .max(500)
    .regex(/^(https:\/\/[\w.@:\/~+-]+|git@[\w.-]+:[\w.\/~+-]+|ssh:\/\/[\w.@:\/~+-]+)$/, "only https://, ssh:// or git@host:path URLs are accepted")
    .refine((value) => !/^https:\/\/[^/]*@/.test(value) && !/^ssh:\/\/[^/:]+:[^/]+@/.test(value), "configure Git credentials separately instead of embedding them in the URL"),
  directory: z.string().regex(/^[\w.-]{1,100}$/).optional(),
});
export const CreateProjectInput = z.object({ name: z.string().regex(/^[\w.-]{1,100}$/) });
export const ProjectMemoryInput = z.object({ optOut: z.boolean() });

export const LoginInput = z.object({ password: z.string().min(1).max(512) });
export const ChangePasswordInput = z.object({ current: z.string().min(1).max(512), next: z.string().min(12).max(512) });

export const MemorySearchInput = z.object({ bank: z.string().max(200), query: z.string().min(1).max(2000) });
export const MemoryRetainInput = z.object({ bank: z.string().max(200), content: z.string().min(1).max(20000), context: z.string().max(200).optional() });

export const ServiceActionInput = z.object({ action: z.enum(["start", "stop", "restart"]) });
export const UsageSettingsInput = z.object({
  agent: z.string().max(40),
  subscriptionMonthlyUsd: z.number().nonnegative().nullable(),
  planLabel: z.string().max(60).nullable(),
});
