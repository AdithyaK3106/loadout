import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Os } from "../../platform/paths";

const REPO = join(import.meta.dir, "..", "..", "..");

// <home> copy wins; the repo copy serves dev runs until the installer ships the registry. The env overrides let tests point elsewhere.
const pick = (home: string, ...rel: string[]) => (existsSync(join(home, ...rel)) ? join(home, ...rel) : join(REPO, ...rel));

export const registryDirFor = (os: Os, home: string) => os.env.LOADOUT_REGISTRY_DIR || pick(home, "registry", "items");
export const lexiconFileFor = (os: Os, home: string) => os.env.LOADOUT_LEXICON_FILE || pick(home, "registry", "lexicon.yaml");
