import { makeCard } from "../core/cards/make";
import { loadCard, passes } from "../core/cards/store";
import { registryDirFor } from "../core/registry/dirs";
import { loadRegistry, userItemsDir } from "../core/registry/load";
import { realOs, resolvePaths } from "../platform/paths";

const out = (s: string) => process.stdout.write(`${s}\n`);
const USAGE = "usage: loadout cards list | make <id>... | make --all [--redo]\n";
const usd = (n: number) => `$${n.toFixed(3)}`;

// DOGFOOD #44: `make` asks Sonnet (through your own `claude`, so it costs tokens) for a card and runs the side-by-side test.
export async function cardsCmd(args: string[]): Promise<number> {
  const os = realOs();
  const { home } = resolvePaths(os);
  const reg = await loadRegistry(registryDirFor(os, home), userItemsDir(home));
  const skills = [...reg.items.values()].filter((i) => i.type === "skill" || i.type === "piece");
  const [sub, ...rest] = args;
  if (sub === "list") {
    for (const i of skills) {
      const c = await loadCard(home, i.id);
      const v = c?.verified;
      const state = !c ? "no card" : c.commit !== (i.source?.commit ?? "") ? "stale (upstream changed)" : !v ? "not tested" : `${passes(c) ? "in use" : "failed"}: card ${v.card.passed}/${v.card.of}, full ${v.full.passed}/${v.full.of}`;
      out(`${i.id}  ${state}${c ? `  ${c.text.length} chars` : ""}`);
    }
    return 0;
  }
  if (sub === "make") {
    const redo = rest.includes("--redo");
    const ids = rest.includes("--all") ? skills.map((i) => i.id) : rest.filter((a) => !a.startsWith("--"));
    if (!ids.length) return (process.stderr.write(USAGE), 2);
    let total = 0;
    let bad = 0;
    for (const id of ids) {
      const item = reg.items.get(id);
      if (!item || !skills.includes(item)) {
        out(`${id}: not a skill in the registry`);
        bad++;
        continue;
      }
      const c = await loadCard(home, id);
      if (!redo && c?.verified && c.commit === (item.source?.commit ?? "")) {
        out(`${id}: already tested (--redo to make it again)`);
        continue;
      }
      const r = await makeCard(home, item);
      total += r.costUsd;
      const v = r.card?.verified;
      if (!r.ok) bad++;
      out(`${id}: ${r.ok && v ? `in use (card ${v.card.passed}/${v.card.of}, full ${v.full.passed}/${v.full.of}, ${r.card!.text.length} chars)` : `not used: ${r.why}`}  ${usd(r.costUsd)}`);
    }
    out(`total ${usd(total)}`);
    return bad ? 1 : 0;
  }
  process.stderr.write(USAGE);
  return 2;
}
