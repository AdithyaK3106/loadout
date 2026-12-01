import type { IntentPlan } from "./types";

export interface Overrides {
  raw: boolean; route: boolean; fast: boolean; split?: boolean; load?: boolean; // load: the prompt started with /load (DOGFOOD #57)
  profile?: "strict" | "spec" | "quick" | "standard";
  force: string[]; pins: string[]; suppress: string[]; models: Record<string, string>; mode2?: string;
  clean: string; // the prompt with the override tokens removed
}

const MODE2 = new Set(["gsd", "superpowers", "bmad", "speckit"]);
const PROFILES = new Set(["strict", "spec", "quick", "standard"]);
const MODELS = new Set(["opus", "sonnet", "haiku"]);

export const none = (prompt: string): Overrides => ({ raw: false, route: false, fast: false, force: [], pins: [], suppress: [], models: {}, clean: prompt });

// `resolve` maps a ref to a registry id; an unknown ref is plain text, not an override.
// Claude Code may hand a slash command over expanded: <command-name>/load</command-name> ... <command-args>task</command-args>.
const LOAD_CMD = /^\s*<command-name>\/load<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/;

export function parseOverrides(prompt: string, resolve: (ref: string) => string | undefined): Overrides {
  const cmd = LOAD_CMD.exec(prompt);
  if (cmd) prompt = `/load ${cmd[1]}`;
  const o = none(prompt);
  // A token is an override only if it matches; applying is a separate step so a rejected line changes nothing.
  const match = (t: string): (() => void) | undefined => {
    if (t === "!raw") return () => void (o.raw = true);
    if (t === "/load") return () => void (o.load = o.route = true);
    if (t === "+route") return () => void (o.route = true);
    if (t === "+fast") return () => void (o.fast = true);
    if (t === "+split") return () => void (o.split = true);
    const m = /^\+model:([a-z-]+)=([a-z]+)$/.exec(t);
    if (m) return MODELS.has(m[2]!) ? () => void (o.models[m[1]!] = m[2]!) : undefined;
    const sign = t[0];
    if (sign !== "+" && sign !== "-") return undefined;
    const ref = t.slice(1);
    if (sign === "+" && PROFILES.has(ref)) return () => void (o.profile = ref as Overrides["profile"]);
    if (!/^[A-Za-z][\w./-]*$/.test(ref)) return undefined;
    const id = resolve(ref);
    return id ? () => void (sign === "+" ? o.force : o.suppress).push(id) : undefined;
  };
  const take = (t: string): boolean => {
    const f = match(t);
    f?.();
    return !!f;
  };
  const lines = prompt.trim().split("\n");
  const keep: string[] = [];
  let fence = false;
  lines.forEach((raw, i) => {
    const line = raw.trim(); // CR, trailing and leading spaces never hide a token
    if (line.startsWith("```")) fence = !fence;
    const parts = line.split(/(\s+)/); // tokens and separators alternate
    const tok = (k: number) => parts[k * 2]!;
    let a = 0;
    let b = Math.ceil(parts.length / 2) - 1;
    const hit = (k: number) => tok(k) !== "" && take(tok(k));
    const all = line === "" ? [] : line.split(/\s+/);
    const fs = all.map(match);
    if (!fence && fs.length && fs.every(Boolean)) return void fs.forEach((f) => f!()); // the whole line is overrides (never inside a code fence)
    if (i === 0) while (a <= b && hit(a)) a++;
    if (i === lines.length - 1) while (b >= a && hit(b)) b--;
    keep.push(parts.slice(a * 2, b * 2 + 1).join(""));
  });
  o.clean = keep.join("\n").trim();
  const w = o.clean.toLowerCase().split(/\s+/);
  const mode2 = (x?: string, y?: string) => (x === "use" && y && MODE2.has(y.replace(/[^a-z]/g, "")) ? y.replace(/[^a-z]/g, "") : undefined);
  o.mode2 = mode2(w[0], w[1]) ?? mode2(w[w.length - 2], w[w.length - 1]);
  return o;
}

export const hasOverrides = (o: Overrides) => o.raw || o.route || o.fast || !!o.split || !!o.profile || !!o.mode2 || o.force.length > 0 || o.suppress.length > 0 || Object.keys(o.models).length > 0;

// FR-R8: overrides beat the scout. Forced items go into the first phase (alone when confidence is low); suppressed ones are removed.
export function applyOverrides(plan: IntentPlan, o: Overrides | undefined, isMode: (id: string) => boolean): IntentPlan {
  if (!o || (!o.force.length && !o.suppress.length && !o.pins.length)) return plan;
  const sup = new Set(o.suppress);
  const modes = { ...(plan.modes ?? {}) };
  const forced = o.force.filter((id) => !sup.has(id));
  for (const id of forced) if (isMode(id)) modes[id] = "on";
  for (const id of sup) if (isMode(id)) modes[id] = "off";
  // Pins only add: they never replace the scout's picks, whatever its confidence.
  const pinned = o.pins.filter((id) => !sup.has(id));
  for (const id of pinned) if (isMode(id)) modes[id] = "on";
  // At low confidence the scout's picks would not activate anyway, so forced and pinned items stand alone.
  const low = plan.confidence < 0.5 && (forced.length > 0 || pinned.length > 0);
  const phases = plan.phases.map((p, i) => {
    if (i !== 0) return { ...p, items: p.items.filter((x) => !sup.has(x)) };
    const base = low ? [] : p.items.filter((x) => !sup.has(x));
    return { ...p, items: [...new Set([...base, ...forced.filter((id) => !isMode(id)), ...pinned.filter((id) => !isMode(id))])] };
  });
  if (low) for (const k of Object.keys(modes)) if (modes[k] === "on" && !forced.includes(k) && !pinned.includes(k)) delete modes[k];
  return { ...plan, phases, modes, confidence: low ? 0.5 : plan.confidence };
}
