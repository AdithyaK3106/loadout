import { listChoices, type Choice } from "../add/choices";
import { doctor } from "../install/doctor";
import type { Run } from "../install/install";
import { SCOUT_MODEL } from "../agy/scout";
import { MODELS } from "../models";
import { planFix } from "./fix";
import { registryDirFor } from "../registry/dirs";
import { loadRegistry, userItemsDir } from "../registry/load";
import { selected, readControls } from "../controls";
import { capState, readLedger } from "../spend";
import { loadSettings } from "../settings";
import { type Os, resolvePaths } from "../../platform/paths";
import type { RegistryItem } from "../types";

export interface CatalogRow { key: string; name: string; kind: "skill" | "subagent" | "mcp" | "mode" | "technique" | "plugin"; source: "vetted" | "yours" | "installed-plugin"; on: boolean; one_line: string; warn: string | null }

const KIND: Record<RegistryItem["type"], CatalogRow["kind"]> = { skill: "skill", agent: "subagent", mcp: "mcp", mode: "mode", piece: "technique", template: "technique", app: "technique" };

export async function catalogRows(os: Os): Promise<CatalogRow[]> {
  const { home } = resolvePaths(os);
  const choices = await listChoices(os);
  const reg = await loadRegistry(registryDirFor(os, home), userItemsDir(home));
  const controls = await readControls(home);
  const itemRow = (i: RegistryItem, on: boolean, warn: string | null): CatalogRow => ({ key: i.id, name: i.name, kind: KIND[i.type], source: i.trust === "community" ? "yours" : "vetted", on, one_line: i.summary, warn });
  const row = (c: Choice): CatalogRow => {
    const item = c.kind === "catalog" ? reg.items.get(c.key) : undefined;
    if (item) return itemRow(item, c.was, c.warn ?? null);
    return { key: c.key, name: c.label, kind: c.kind === "plugin" ? "plugin" : "skill", source: c.kind === "plugin" ? "installed-plugin" : "yours", on: c.was, one_line: c.note ?? "", warn: c.warn ?? null };
  };
  const listed = new Set(choices.map((c) => c.key));
  const own = [...reg.items.values()].filter((i) => i.trust === "community" && !listed.has(i.id));
  return [...choices.map(row), ...own.map((i) => itemRow(i, selected(controls, i), null))];
}

export async function models(os: Os, host: string) {
  const { settings } = await loadSettings(resolvePaths(os).home);
  if (host === "antigravity") return { host, scout: { current: SCOUT_MODEL, default: SCOUT_MODEL, choices: [SCOUT_MODEL] }, worker: { current: "session", default: "session", choices: ["session"] } };
  const choices = [...MODELS].reverse();
  return {
    host,
    scout: { current: settings.scout_model, default: "haiku", choices },
    worker: { current: settings.worker_model ?? "per-phase", default: "session", choices: ["session", ...choices] },
  };
}

async function monthSpend(home: string, cap: number | "none") {
  const l = await readLedger(home);
  const { spent, hit } = capState(l, cap);
  return { month_usd: spent, scout_usd: l.scout, workers_usd_estimated: l.workers, cap, paused: hit, ignored_this_month: l.ignore };
}

export async function status(os: Os, run?: Run) {
  const on = (await catalogRows(os)).filter((r) => r.on).map((r) => ({ key: r.key, name: r.name, kind: r.kind }));
  const problems = (await doctor({ os, ...(run ? { run } : {}) })).filter((c) => c.status !== "ok").map((c) => ({ check: c.name, status: c.status, says: c.detail, ...(c.fix ? { fix: c.fix } : {}) }));
  const { steps, manual } = await planFix(os, run);
  const { settings: s } = await loadSettings(resolvePaths(os).home);
  return {
    on,
    settings: { stack: s.stack, scout_model: s.scout_model, worker_model: s.worker_model ?? "per-phase", big_jobs: s.checkpoint.mode === "auto_approve" ? "always" : "ask", spend_cap: s.spend_cap, companions: s.companions },
    start_check: { state: problems.some((p) => p.status === "fail") ? "broken" : problems.length ? "warn" : "ok", problems },
    spend: await monthSpend(resolvePaths(os).home, s.spend_cap),
    needs_user: [
      ...steps.map((s) => ({ id: s.id, says: `Something is broken (${s.check}). May loadout ${s.says}?`, then: `loadout ai fix, then loadout ai fix --yes --only ${s.id} --plan-token <token>` })),
      ...manual.map((c) => ({ id: c.name.replace(/ /g, "-"), says: `${c.name}: ${c.detail}${c.fix ? ` (${c.fix})` : ""}`, then: "the user has to do this by hand" })),
    ],
  };
}
