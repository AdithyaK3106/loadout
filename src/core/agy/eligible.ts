import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Os, resolvePaths } from "../../platform/paths";
import { type Controls, selectedAgy } from "../controls";
import { detectProject, type ProjectInfo } from "../detect";
import { mcpOf, proxyable } from "../mcp";
import { registryDirFor } from "../registry/dirs";
import { loadRegistry, userItemsDir } from "../registry/load";
import { itemSource, readLockState, runsInline, verifyItems } from "../registry/lock";
import { unmet } from "../requirements";
import { inProject } from "../plugins/skills";
import type { Registry } from "../types";

// What Antigravity may be offered in this project: ticked, its requirements met, and its content on disk and unchanged.
export async function eligible(os: Os, project: string, controls: Controls, secrets: (name: string) => Promise<boolean>): Promise<{ reg: Registry; ids: Set<string>; info: ProjectInfo }> {
  const { home } = resolvePaths(os);
  const reg = await loadRegistry(registryDirFor(os, home), userItemsDir(home));
  const info = detectProject(project);
  const env = { platform: os.platform, project: info, hasBinary: (n: string) => Bun.which(n, { PATH: os.env.PATH }) !== null, hasSecret: secrets, trusted: controls.trusted };
  const ready: string[] = [];
  for (const item of reg.items.values()) {
    if (!["skill", "piece", "mode", "mcp"].includes(item.type) || !selectedAgy(controls, item) || !inProject(item.id, project)) continue;
    if (await unmet(item, env)) continue;
    if (item.type === "mcp") {
      const m = mcpOf(item);
      if (proxyable(m) && (await Promise.all(m.secrets.map(secrets))).every(Boolean)) ready.push(item.id);
      continue;
    }
    const src = itemSource(home, item);
    if (!src) continue;
    if (item.type === "mode" ? existsSync(src) || (await runsInline(item, src)) : existsSync(join(src, "SKILL.md"))) ready.push(item.id);
  }
  const lock = (await readLockState(home)).lock;
  const content = ready.filter((id) => reg.items.get(id)!.type !== "mcp");
  const ok = new Set((await verifyItems(content, reg, lock, home)).ok);
  return { reg, info, ids: new Set(ready.filter((id) => reg.items.get(id)!.type === "mcp" || ok.has(id))) };
}
