import { Archive, Box, Cloud, Database, FileText, HardDrive, KeyRound, Plug, Terminal } from "lucide-react";
import { cx } from "./ui";

const brands: Record<string, { asset: string; tone: string }> = {
  "claude-code": { asset: "claude", tone: "bg-[#f7e6dd] text-[#9c4c32]" },
  codex: { asset: "openai", tone: "bg-[#e3efe8] text-[#24543d]" },
  obsidian: { asset: "obsidian", tone: "bg-[#eee6f8] text-[#653ca0]" },
  notion: { asset: "notion", tone: "bg-[#eeeef1] text-[#222328]" },
  gemini: { asset: "googlegemini", tone: "bg-[#eaeafb] text-[#49499e]" },
  ollama: { asset: "ollama", tone: "bg-[#ecefeb] text-[#2c3b31]" },
  github: { asset: "github", tone: "bg-[#ebeaf1] text-[#302d47]" },
  docker: { asset: "docker", tone: "bg-[#e3effc] text-[#1b62ad]" },
  git: { asset: "git", tone: "bg-[#fae8e1] text-[#a14631]" },
  tailscale: { asset: "tailscale", tone: "bg-[#e8edeb] text-[#343e38]" },
  postgresql: { asset: "postgresql", tone: "bg-[#e4edf7] text-[#2c5a85]" },
  "hetzner-storagebox": { asset: "hetzner", tone: "bg-[#fbe6e7] text-[#ae2435]" },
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
    <span aria-hidden="true" className={cx("inline-grid shrink-0 place-items-center rounded-[28%]", brand?.tone ?? "bg-accent-soft text-ink")} style={{ width: size, height: size }}>
      {brand ? (
        <span className="block bg-current" style={{ width: mark, height: mark, mask: `url(/providers/${brand.asset}.svg) center / contain no-repeat` }} />
      ) : <Icon size={mark} strokeWidth={1.8} />}
    </span>
  );
}

export function repositoryProvider(remote: string | null | undefined): string {
  return /(?:^|[@/])github\.com(?=[:/]|$)/i.test(remote ?? "") ? "github" : "git";
}
