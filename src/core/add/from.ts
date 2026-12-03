import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Os, resolvePaths } from "../../platform/paths";
import { setTrust } from "../controls";
import { installContent, libKey } from "../library/fetch";
import { registryDirFor } from "../registry/dirs";
import { loadRegistry, userItemsDir } from "../registry/load";
import { hashSource, itemSource, writeRegistryFiles } from "../registry/lock";
import { RegistryItemSchema } from "../types";
import { contentHash, type Found, type Scan } from "./repo";

export type Origin = { repo: string; commit: string } | { folder: string };
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^\.+/, "") || "x";

// The whole path, so two folders of one name stay two items.
export function itemId(origin: Origin, found: Found): string {
  const prefix = "repo" in origin ? ["github", ...origin.repo.toLowerCase().split("/")] : ["local"];
  return [...prefix, ...found.path.split("/").map(slug)].join("/");
}

const contentOf = (s: Found) => s.files.map((f) => ({ rel: f.path.slice(s.path.length + 1), data: f.data, mode: f.mode }));

// What installing would write: new, the same content already there, or other content there (never mixed in).
export async function stateOf(os: Os, origin: Origin, s: Found): Promise<"new" | "same" | "other"> {
  const dest = join(resolvePaths(os).home, "library", libKey(itemId(origin, s)));
  if (!existsSync(dest)) return "new";
  return (await hashSource(dest)) === (await contentHash(contentOf(s))) ? "same" : "other";
}

// The user has seen the content. `trustRisky` also trusts what carries scripts or network lines.
export async function installFound(os: Os, scan: Scan, origin: Origin, trustRisky: boolean): Promise<{ added: string[]; kept: string[]; risky: string[]; fresh: string[] }> {
  const { home } = resolvePaths(os);
  const added: string[] = [];
  const kept: string[] = [];
  const risky: string[] = [];
  const fresh: string[] = [];
  for (const s of scan.skills) {
    const id = itemId(origin, s);
    const content = contentOf(s);
    const words = s.name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const from = "repo" in origin ? origin.repo : "a local folder";
    const item = RegistryItemSchema.parse({
      id, type: "skill", name: s.name.slice(0, 60), summary: s.description || `Skill ${s.name} from ${from}`.slice(0, 110), aliases: [words.join("-")], tags: words.filter((w) => w.length > 2).slice(0, 6), stacks: ["any"], phases: [], triggers: words.filter((w) => w.length > 3),
      trust: "community", tier: "dormant", activation: { skill: { path: libKey(id) } },
      ...("repo" in origin ? { source: { repo: origin.repo, commit: origin.commit, path: s.path, license: scan.license, sha256: await contentHash(content) } } : {}),
    });
    const dest = itemSource(home, item) ?? "";
    if (existsSync(dest)) {
      if ((await hashSource(dest)) !== (await contentHash(content))) {
        kept.push(id);
        continue;
      }
    } else if (item.source) await installContent(home, item, content);
    else {
      for (const f of content) {
        const to = join(dest, ...f.rel.split("/"));
        await mkdir(dirname(to), { recursive: true });
        await writeFile(to, f.data, { mode: f.mode & 0o100 ? 0o755 : 0o644 });
      }
    }
    const yaml = join(userItemsDir(home), `${libKey(id)}.yaml`);
    if (!existsSync(yaml)) fresh.push(id);
    await mkdir(userItemsDir(home), { recursive: true });
    await Bun.write(yaml, Bun.YAML.stringify(item, null, 2));
    if (!trustRisky && (s.scripts.length || s.network.length)) risky.push(id);
    else await setTrust(home, id, true);
    added.push(id);
  }
  await writeRegistryFiles(home, await loadRegistry(registryDirFor(os, home), userItemsDir(home)));
  return { added, kept, risky, fresh };
}

export async function removeOwn(os: Os, ids: string[]): Promise<void> {
  const { home } = resolvePaths(os);
  for (const id of ids) {
    await rm(join(userItemsDir(home), `${libKey(id)}.yaml`), { force: true });
    await rm(join(home, "library", libKey(id)), { recursive: true, force: true });
    await setTrust(home, id, false);
  }
  await writeRegistryFiles(home, await loadRegistry(registryDirFor(os, home), userItemsDir(home)));
}
