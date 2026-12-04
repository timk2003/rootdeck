export const GENERAL_MEMORY_BANK = "rootdeck::general";

export const NOTE_SOURCES = ["obsidian", "notion", "documents"] as const;
export type NoteSource = (typeof NOTE_SOURCES)[number];

export const NOTE_SOURCE_LABEL: Record<NoteSource, string> = {
  obsidian: "Obsidian",
  notion: "Notion",
  documents: "Local documents",
};

export const MAX_NOTE_BYTES = 200_000;
export const MAX_IMPORT_BATCH_BYTES = 900_000;
export const MAX_IMPORT_BATCH_FILES = 100;

export function isNoteSourceName(name: string): boolean {
  return name.length > 0 && name.length <= 200 && name.trim() === name &&
    !name.startsWith(".") && !/[\/\\\u0000-\u001f\u007f]/.test(name);
}

export function isNotePath(source: NoteSource, relativePath: string): boolean {
  if (!relativePath || relativePath.length > 1200 || /[\\\u0000-\u001f\u007f]/.test(relativePath)) return false;
  const segments = relativePath.split("/");
  if (segments.some((part) => !part || part.startsWith("."))) return false;
  if (source === "obsidian" || source === "notion") return /\.(md|markdown)$/i.test(relativePath);
  return /\.(md|mdx|markdown|txt)$/i.test(relativePath);
}

export interface DocumentImportResult {
  imported: string[];
  skipped: { name: string; reason: string }[];
  error?: string;
}
