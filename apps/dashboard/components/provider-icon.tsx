import { Archive, Box, Cloud, Database, FileText, HardDrive, KeyRound, Plug, Terminal } from "lucide-react";
import type { CSSProperties } from "react";

const brands: Record<string, { asset: string; surface: string; ink: string }> = {
  "claude-code": { asset: "claude", surface: "#f7e6dd", ink: "#9c4c32" },
  codex: { asset: "openai", surface: "#e3efe8", ink: "#24543d" },
  obsidian: { asset: "obsidian", surface: "#eee6f8", ink: "#653ca0" },
  notion: { asset: "notion", surface: "#eeeef1", ink: "#222328" },
  gemini: { asset: "googlegemini", surface: "#eaeafb", ink: "#49499e" },
  ollama: { asset: "ollama", surface: "#ecefeb", ink: "#2c3b31" },
  github: { asset: "github", surface: "#ebeaf1", ink: "#302d47" },
  docker: { asset: "docker", surface: "#e3effc", ink: "#1b62ad" },
  git: { asset: "git", surface: "#fae8e1", ink: "#a14631" },
  tailscale: { asset: "tailscale", surface: "#e8edeb", ink: "#343e38" },
  postgresql: { asset: "postgresql", surface: "#e4edf7", ink: "#2c5a85" },
  "hetzner-storagebox": { asset: "hetzner", surface: "#fbe6e7", ink: "#ae2435" },
};

const symbols: Record<string, typeof Box> = {
  documents: FileText, shell: Terminal, local: HardDrive, s3: Cloud, sftp: KeyRound, database: Database, backup: Archive, mcp: Plug, openrouter: Cloud, lmstudio: HardDrive, hindsight: Database, groq: Cloud,
};

export function ProviderIcon({ id, size = 34 }: { id: string; size?: number }) {
  const normalized = id.toLowerCase().replace(/^agent-/, "").replace(/^backup-.+/, "backup");
  const key = normalized === "openai" || normalized === "openai-compatible" ? "codex" : normalized === "anthropic" ? "claude-code" : normalized;
  const brand = Object.hasOwn(brands, key) ? brands[key] : undefined;
  const Icon = (Object.hasOwn(symbols, key) ? symbols[key] : undefined) ?? Box;
  const mark = Math.round(size * .49);
  return (
    <span aria-hidden="true" className={brand ? "rd-provider-icon" : "rd-icon-tile"}
      style={{
        width: size,
        height: size,
        ...(brand ? { "--provider-surface": brand.surface, "--provider-ink": brand.ink } : {}),
      } as CSSProperties}>
      {brand ? (
        <span className="block bg-current" style={{ width: mark, height: mark, mask: `url(/providers/${brand.asset}.svg) center / contain no-repeat` }} />
      ) : <Icon size={mark} strokeWidth={1.8} />}
    </span>
  );
}

export function repositoryProvider(remote: string | null | undefined): string {
  return /(?:^|[@/])github\.com(?=[:/]|$)/i.test(remote ?? "") ? "github" : "git";
}
