import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { z } from "zod";
import { writeFileAtomic } from "../platform/fsx";
import { withLock } from "../platform/locks";
import { PHASE_KINDS } from "./types";

// ARCH §9.1 (the parts that exist so far). Everything is optional: a missing file means the defaults in code.
const model = z.enum(["opus", "sonnet", "haiku"]);
const effort = z.enum(["low", "medium", "high"]);
export const SettingsSchema = z.object({
  // SIMPLIFY §7, §8: written by `loadout ai set` (and guided setup).
  scout_model: model.default("haiku"),
  // Unset: the built-in per-phase models. "session": workers are launched with no model, so they run on the session's.
  worker_model: z.enum(["session", "opus", "sonnet", "haiku"]).optional(),
  spend_cap: z.union([z.number().min(0).max(100_000), z.literal("none")]).default(10),
  stack: z.string().max(200).default(""),
  companions: z.array(z.string().regex(/^[A-Za-z0-9._\/-]+$/)).max(10).default([]),
  models: z.partialRecord(z.enum(PHASE_KINDS), z.object({ model: model.optional(), effort: effort.optional() }).strict()).default({}),
  checkpoint: z.object({ mode: z.enum(["ask", "auto_approve", "stop"]).default("ask") }).strict().default({ mode: "ask" }),
  // approve_write: the MCP servers that may write in headless runs, where nobody can answer a dialog.
  headless: z.object({ checkpoint: z.enum(["stop", "auto_approve"]).default("stop"), approve_write: z.array(z.string()).default([]) }).strict().default({ checkpoint: "stop", approve_write: [] }),
  // SIMPLIFY §2: "coding" adds one line to every prompt and the model calls loadout_route for coding ones. "raw" routes only /load,
  // +route and +<id>; "auto" (dev) routes every prompt smart skip lets through.
  routing: z.object({ default: z.enum(["coding", "raw", "auto"]).default("coding") }).strict().default({ default: "coding" }),
  // A one-line notice at session start when a newer release exists (at most once a day).
  updates: z.object({ notice: z.boolean().default(true) }).strict().default({ notice: true }),
  gates: z.object({ semantic: z.boolean().default(true) }).strict().default({ semantic: true }),
  // Tests, bug hunt and research may run two at a time: "allow" does it without +fast or size L.
  parallel: z.object({ default: z.enum(["deny", "allow"]).default("deny") }).strict().default({ default: "deny" }),
  fix_loop: z.object({ max_rounds: z.number().int().min(0).max(5).default(3), escalate_after: z.number().int().min(0).max(5).default(2), severity_threshold: z.enum(["low", "medium", "high"]).default("medium") }).strict().default({ max_rounds: 3, escalate_after: 2, severity_threshold: "medium" }),
}).strict();
export type Settings = z.infer<typeof SettingsSchema>;

export const settingsFile = (home: string) => join(home, "config.yaml");
export const defaults = (): Settings => SettingsSchema.parse({});

// Raw text -> validated settings, or a message. Unknown keys are errors so a typo is never silently ignored.
export function parseSettings(text: string): { ok: true; value: Settings } | { ok: false; error: string } {
  try {
    const r = SettingsSchema.safeParse(text.trim() ? (Bun.YAML.parse(text) ?? {}) : {});
    return r.success ? { ok: true, value: r.data } : { ok: false, error: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
  } catch (e) {
    return { ok: false, error: `not valid YAML: ${(e as Error).message.split("\n")[0]}` };
  }
}

// Gateway side: never throws; a bad file gives the defaults and the reason.
export async function loadSettings(home: string): Promise<{ settings: Settings; warning?: string }> {
  const f = Bun.file(settingsFile(home));
  if (!(await f.exists())) return { settings: defaults() };
  const r = parseSettings(await f.text().catch(() => ""));
  return r.ok ? { settings: r.value } : { settings: defaults(), warning: `config.yaml ignored: ${r.error}` };
}

// "models.code.model" style paths into the raw object.
function setPath(obj: Record<string, unknown>, path: string[], value: unknown): void {
  let cur = obj;
  for (const k of path.slice(0, -1)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") throw new Error(`bad key ${k}`);
    const next = cur[k];
    cur = (cur[k] = next && typeof next === "object" && !Array.isArray(next) ? next : {}) as Record<string, unknown>;
  }
  const last = path[path.length - 1]!;
  if (last === "__proto__" || last === "constructor" || last === "prototype") throw new Error(`bad key ${last}`);
  cur[last] = value;
}

function unsetPath(obj: Record<string, unknown>, path: string[]): void {
  let cur: unknown = obj;
  for (const k of path.slice(0, -1)) cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[k] : undefined;
  if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, path[path.length - 1]!)) throw new Error(`${path.join(".")} is not set`);
  delete (cur as Record<string, unknown>)[path[path.length - 1]!];
}

// model: +model:<kind>= override > config.yaml > built-in policy (one place for buildRun and spawnFix).
export function resolveModel(kind: string, builtin: { model: string; effort: string }, settings?: Settings, forced?: Record<string, string>): { model: string; effort: string } {
  const f = forced?.[kind];
  const cfg = (settings?.models as Record<string, { model?: string; effort?: string }> | undefined)?.[kind];
  return { model: (["opus", "sonnet", "haiku"].includes(f ?? "") ? f : cfg?.model) ?? settings?.worker_model ?? builtin.model, effort: cfg?.effort ?? builtin.effort };
}

export const getPath = (obj: unknown, path: string[]): unknown => path.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);
const scalar = (v: string): unknown => (v === "true" ? true : v === "false" ? false : /^-?\d+$/.test(v) ? Number(v) : v);

// Validates the whole result before writing; the file is only replaced when the new settings parse.
// shortcut: YAML.stringify drops comments in config.yaml; keep a comment-preserving writer for when users annotate it.
export const setSetting = (home: string, key: string, value: string | undefined) => setRaw(home, key, value === undefined ? undefined : scalar(value));

// The value as it goes into the file; undefined removes the key.
export async function setRaw(home: string, key: string, value: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  await mkdir(home, { recursive: true });
  return withLock(settingsFile(home), "settings", () => setSettingLocked(home, key, value));
}

// What the file says today (not the defaults), so a change can be put back exactly.
export async function rawSetting(home: string, key: string): Promise<unknown> {
  const text = await Bun.file(settingsFile(home)).text().catch(() => "");
  return getPath(text.trim() ? Bun.YAML.parse(text) : {}, key.split("."));
}
async function setSettingLocked(home: string, key: string, value: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const f = Bun.file(settingsFile(home));
  let obj: Record<string, unknown>;
  try {
    const raw = (await f.exists()) ? Bun.YAML.parse(await f.text()) : {};
    obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  } catch (e) {
    return { ok: false, error: `config.yaml is not valid YAML (${(e as Error).message.split("\n")[0]}): fix it by hand` };
  }
  try {
    if (value !== undefined) setPath(obj, key.split("."), value);
    else if (getPath(obj, key.split(".")) !== undefined || key !== "") unsetPath(obj, key.split("."));
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  const text = Bun.YAML.stringify(obj, null, 2) + "\n";
  const v = parseSettings(text);
  if (!v.ok) return v;
  await mkdir(home, { recursive: true });
  await writeFileAtomic(settingsFile(home), text);
  return { ok: true };
}
