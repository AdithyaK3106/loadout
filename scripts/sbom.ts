import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// CycloneDX 1.5 list of what the binary bundles: the runtime dependencies and theirs, read from node_modules. Bun itself is
// listed as the runtime that `bun build --compile` puts in every binary.
const ROOT = join(import.meta.dir, "..");
type Pkg = { name: string; version: string; license?: string; dependencies?: Record<string, string> };
const pkg = async (f: string) => JSON.parse(await readFile(f, "utf8")) as Pkg;

// Node's lookup: the nearest node_modules going up from the package that asks.
async function find(from: string, name: string): Promise<{ dir: string; p: Pkg } | undefined> {
  for (let d = from; ; d = dirname(d)) {
    const dir = join(d, "node_modules", name);
    const p = await pkg(join(dir, "package.json")).catch(() => undefined);
    if (p) return { dir, p };
    if (d === ROOT || d === dirname(d)) return undefined;
  }
}

export async function sbom(version: string) {
  const root = await pkg(join(ROOT, "package.json"));
  const seen = new Map<string, Pkg>();
  const walk = async (from: string, deps: Record<string, string> = {}) => {
    for (const name of Object.keys(deps)) {
      const hit = await find(from, name);
      if (!hit) throw new Error(`sbom: ${name} is not installed`);
      const id = `${hit.p.name}@${hit.p.version}`;
      if (seen.has(id)) continue;
      seen.set(id, hit.p);
      await walk(hit.dir, hit.p.dependencies);
    }
  };
  await walk(ROOT, root.dependencies);
  const purl = (n: string, v: string) => `pkg:npm/${n.replace("@", "%40")}@${v}`;
  return {
    bomFormat: "CycloneDX", specVersion: "1.5", version: 1,
    metadata: { component: { type: "application", name: "loadout", version } },
    components: [
      { type: "platform", name: "bun", version: Bun.version, licenses: [{ license: { id: "MIT" } }] },
      ...[...seen.values()].sort((a, b) => a.name.localeCompare(b.name)).map((p) => ({ type: "library", name: p.name, version: p.version, purl: purl(p.name, p.version), ...(p.license ? { licenses: [{ license: { id: p.license } }] } : {}) })),
    ],
  };
}
