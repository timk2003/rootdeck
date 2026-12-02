import { ConfigSchema, type Config } from "@rootdeck/shared";
import { readJson, writeFileAtomic } from "./fsutil.ts";

export class ConfigStore {
  private current: Config;
  private file: string;
  constructor(
    file: string,
    initial: Config,
  ) {
    this.file = file;
    this.current = initial;
  }

  static async load(file: string): Promise<ConfigStore> {
    const raw = await readJson<unknown>(file);
    const parsed = ConfigSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      throw new Error(`Invalid configuration in ${file}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    }
    return new ConfigStore(file, parsed.data);
  }

  get(): Config {
    return this.current;
  }

  async update(mutator: (c: Config) => Config | void): Promise<Config> {
    const draft = structuredClone(this.current);
    const result = mutator(draft) ?? draft;
    const parsed = ConfigSchema.parse(result);
    await writeFileAtomic(this.file, JSON.stringify(parsed, null, 2) + "\n", 0o640);
    this.current = parsed;
    return parsed;
  }
}
