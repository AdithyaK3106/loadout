import { z } from "zod";
import { claudeJson, type ClaudeOut } from "./claude";
import { EMBEDDED } from "./install/embedded.generated";
import { IntentPlanSchema } from "./types";
import type { Os } from "../platform/paths";

// DOGFOOD #62: for /load the gateway runs the scout itself (Haiku in print mode) inside the prompt hook, so the main model starts
// with the plan already applied: no Agent call and no extra main turns. The rules are the scout agent's own (one source).
const AGENT = EMBEDDED["assets/agents/loadout-scout.md"] ?? "";
const [from, to] = [AGENT.indexOf("2. Decide"), AGENT.indexOf("4. Call")];
if (from < 0 || to < from) throw new Error("loadout-scout.md lost its '2. Decide' or '4. Call' marker: the inline scout would run without rules");
const RULES = AGENT.slice(from, to).trim();
export const SCOUT_SYSTEM = `You are loadout's scout. You choose add-ons for exactly one request and you do nothing else.
The input is the scout context as JSON: request, project, active, overrides, constraints, setup and the add-on index.
${RULES}
Answer with the plan only, as JSON matching the schema.`;
// claude --json-schema rejects the draft-2020-12 $schema key zod adds
const { $schema: _, ...SCHEMA } = z.toJSONSchema(IntentPlanSchema, { unrepresentable: "any" });

export type ScoutFn = (context: object) => Promise<ClaudeOut<unknown>>;
// NFR-2: scout p95 <= 8 s; past 20 s the hook gives up and the scout subagent runs instead.
export const inlineScout = (o: { os?: Os; bin?: string; timeoutMs?: number; model?: () => Promise<string> } = {}): ScoutFn => async (context) =>
  claudeJson<unknown>(JSON.stringify(context), SCHEMA, { ...o, timeoutMs: o.timeoutMs ?? 20_000, model: (await o.model?.()) ?? "haiku", budgetUsd: 0.05, system: SCOUT_SYSTEM });
