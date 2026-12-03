import type { ProjectInfo } from "./detect";
import type { RegistryItem } from "./types";

export interface ReqEnv {
  platform: string;
  project: ProjectInfo;
  hasBinary: (name: string) => boolean;
  hasSecret: (name: string) => Promise<boolean>;
  trusted: string[];
  selected?: (item: RegistryItem) => boolean;
}

// First unmet requirement as a short reason with a fix hint, or undefined (FR-A6, FR-S2). Never includes a secret's value.
export async function unmet(item: RegistryItem, env: ReqEnv): Promise<string | undefined> {
  if (!item.platforms.includes(env.platform)) return `not supported on ${env.platform}`;
  if (env.selected && !env.selected(item)) return "not selected: switch it on with loadout ai add";
  if (item.trust === "community" && !env.trusted.includes(item.id)) return "community item not trusted yet: add it again with loadout ai add --from and review it";
  const r = item.requires;
  if (!r) return undefined;
  for (const b of r.binaries) if (!env.hasBinary(b)) return `needs "${b}" on PATH`;
  if (r.git_repo && !env.project.git_repo) return "needs a git repository";
  if (r.test_runner && !env.project.test_runner) return "needs a test runner in the project";
  for (const s of r.secrets) if (!(await env.hasSecret(s))) return `needs the secret ${s}: set it in your environment`;
  return undefined;
}
