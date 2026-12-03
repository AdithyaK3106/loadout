import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { type Os, realOs, resolvePaths } from "../../platform/paths";
import { modeTexts } from "../activators/modes";
import { libraryDir } from "../activators/skills";
import { readyCard } from "../cards/store";
import { isOff, pinsFor, readControls } from "../controls";
import { logEvent } from "../events";
import { applyOverrides, parseOverrides } from "../overrides";
import { expandPlan } from "../planner/expand";
import { fallbackPlan } from "../planner/fallback";
import { collapsePlan } from "../planner/split";
import { validatePlan } from "../planner/validate";
import { buildIndex } from "../registry/load";
import type { ScoutFn } from "../scout";
import { PHASE_KINDS, type IntentPlan, RISKS, type Registry } from "../types";
import { eligible } from "./eligible";
import { agyScout } from "./scout";
import { writeAgyState } from "./state";

const MAX_SKILL_CHARS = 6000;

export interface RouteOpts { os?: Os; prompt: string; project: string; conversation: string; scout?: ScoutFn; hasSecret?: (name: string) => Promise<boolean> }

async function skillBlock(home: string, reg: Registry, id: string): Promise<string> {
  const item = reg.items.get(id)!;
  const full = join(libraryDir(home, id), "SKILL.md");
  const card = await readyCard(home, item);
  const text = card?.text ?? (await readFile(full, "utf8"));
  if (text.length > MAX_SKILL_CHARS) return `## Skill ${item.name}\nRead ${full} and follow it.`;
  return `## Skill ${item.name} (files in ${libraryDir(home, id)})\n${text.trim()}`;
}

// One prompt's add-ons as text for the model. Antigravity notices a new skill folder only on the next turn, so nothing is linked.
export async function routeAgy(o: RouteOpts): Promise<string | undefined> {
  const os = o.os ?? realOs();
  const { home } = resolvePaths(os);
  const controls = await readControls(home);
  if (isOff(controls, o.project)) return undefined;
  const secrets = o.hasSecret ?? (async (n: string) => (await import("../../gateway/handlers")).defaultHasSecret(n));
  const { reg, ids, info } = await eligible(os, o.project, controls, secrets);
  const refs = new Map<string, string>();
  for (const it of reg.items.values()) for (const k of it.aliases) refs.set(k.toLowerCase(), it.id);
  for (const it of reg.items.values()) refs.set(it.id.toLowerCase(), it.id); // ids win over any alias
  const ov = parseOverrides(o.prompt, (r) => refs.get(r.toLowerCase()));
  if (ov.raw || !ov.clean) return undefined;
  ov.pins = pinsFor(controls, o.project).map((p) => refs.get(p.toLowerCase())).filter((p): p is string => !!p && !ov.suppress.includes(p));

  const sub: Registry = { ...reg, items: new Map([...reg.items].filter(([id]) => ids.has(id))) };
  let plan: IntentPlan;
  let by = "scout";
  // A forced +id already decides: no model call, so no quota. Pins only add to what the scout picks.
  if (ov.force.length) {
    by = "forced";
    plan = { tier: "small", phases: [{ key: "p1", kind: "task", goal: "handle the request", size: "S", items: [], depends_on: [] }], risk: [], reasons: {}, confidence: 1 };
  } else {
    const context = {
      api_version: 1,
      request: { id: "agy", prompt: ov.clean, mode: "new", replan: null },
      project: { ...info, cwd_basename: basename(o.project) },
      active: { items: [], modes: {} },
      overrides: { force: [], suppress: ov.suppress, profile: null, fast: false, models: {} },
      constraints: { max_domain_skills_per_phase: 3, tiers: "small=1 phase; medium=2; big=3+", phase_kinds: PHASE_KINDS, risks: RISKS },
      setup: { unmet: {} },
      index: buildIndex([...sub.items.values()]),
    };
    const found = await (o.scout ?? agyScout({ os }))(context).catch((e) => ({ why: String(e).slice(0, 80) }));
    const v = "value" in found ? validatePlan(found.value, sub) : undefined;
    if (v?.ok) plan = v.plan;
    else ((by = "keywords"), (plan = fallbackPlan(ov.clean, sub)));
  }
  plan = applyOverrides(plan, ov, (id) => reg.items.get(id)?.type === "mode");
  const x = expandPlan(collapsePlan(plan, reg, [...ov.force, ...ov.pins]), reg);
  const skills = x.skills.filter((id) => ids.has(id));
  const modes = await modeTexts(x.modes.filter((id) => ids.has(id)), reg, home);
  const picked = x.lowConfidence ? [] : collapsePlan(plan, reg).phases[0]!.items;
  const mcp = picked.filter((id) => ids.has(id) && reg.items.get(id)!.type === "mcp").slice(0, 3);
  const applied = [...skills, ...modes.map((m) => m.id), ...mcp];

  await writeAgyState(home, o.project, { conversation: o.conversation, applied, mcp, at: Date.now() });
  await logEvent(home, /^[A-Za-z0-9-]{1,64}$/.test(o.conversation) ? o.conversation : "agy", "plan", { agent: "antigravity", by, items: applied }, Date.now()).catch(() => {});
  if (!applied.length) return "[loadout] Loadout added nothing for this prompt. Do the request.";
  const blocks: string[] = [`[loadout] For this prompt use: ${applied.map((id) => reg.items.get(id)!.name).join(", ")}. Say that in one short line, then do the request.`];
  for (const id of skills) blocks.push(await skillBlock(home, reg, id));
  for (const m of modes) blocks.push(`## ${reg.items.get(m.id)!.name}\n${m.text}`);
  if (mcp.length) blocks.push(`## MCP servers through loadout\n${mcp.join(", ")}. Call them with the MCP server loadout_loadout: loadout_find (search their tools), loadout_describe, loadout_call {server, tool, arguments}.`);
  return blocks.join("\n\n");
}
