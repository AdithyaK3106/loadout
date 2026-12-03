import { existsSync, statSync } from "node:fs";
import { applyChanges, changedSomething, message, planChanges, type Plan } from "../add/apply";
import { listChoices } from "../add/choices";
import { installFound, itemId, type Origin, stateOf } from "../add/from";
import { newId, pushRun, type Run } from "../add/history";
import { parseRepoArg, readFolder, scanRepo, type Scan } from "../add/repo";
import { markSeen } from "../add/seen";
import { groups, type UndoDeps, undoGroup } from "../add/undo";
import { readControls, setCatalog } from "../controls";
import { fetchBytes } from "../library/fetch";
import { readTarGz } from "../library/tar";
import { loadSettings, rawSetting, setRaw } from "../settings";
import { readLedger, setIgnore } from "../spend";
import { type Os, resolvePaths } from "../../platform/paths";
import { AiError, needsInput, usage } from "./envelope";
import { catalogRows } from "./read";
import { createToken, takeToken } from "./tokens";

export interface Net { resolve(repo: string): Promise<string>; get(url: string): Promise<Uint8Array> }
export const githubNet: Net = {
  resolve: async (repo) => {
    const sha = new TextDecoder().decode(await fetchBytes(`https://api.github.com/repos/${repo}/commits/HEAD`, 100, 15_000, { Accept: "application/vnd.github.sha" })).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`could not read the latest commit of ${repo}`);
    return sha;
  },
  get: (url) => fetchBytes(url),
};

// One history entry per call that changed something. Without --group the entry is its own group.
export async function recordRun(home: string, run: Omit<Run, "at" | "id" | "adopted" | "undone"> & Partial<Run>, group?: string): Promise<string> {
  const id = newId();
  await pushRun(home, { at: new Date().toISOString(), adopted: [], undone: [], ...run, id, group: group ?? id });
  return group ?? id;
}

async function readFrom(os: Os, from: string, net: Net): Promise<{ origin: Origin; scan: Scan }> {
  if (existsSync(from)) {
    if (!statSync(from).isDirectory()) throw usage(`${from} is not a folder`, "--from takes a folder or owner/repo");
    const scan = scanRepo(await readFolder(from));
    if (!scan.skills.length) throw new AiError("no_skills", `${from} has no skills (no folder with a SKILL.md)`, "pick a folder that holds a SKILL.md");
    return { origin: { folder: from }, scan };
  }
  const spec = parseRepoArg(from.replace(/^https:\/\/github\.com\//, "").replace(/(\.git)?\/?$/, ""));
  if (!spec) throw usage(`${from} is neither a folder nor a repository`, "--from takes a folder or owner/repo (GitHub)");
  const commit = spec.commit ?? (await net.resolve(spec.repo));
  const scan = scanRepo(readTarGz(await net.get(`https://codeload.github.com/${spec.repo}/tar.gz/${commit}`), { maxEntries: 5000 }));
  if (!scan.skills.length) throw new AiError("no_skills", `${spec.repo} has no skills (no folder with a SKILL.md)`, "pick another repository");
  return { origin: { repo: spec.repo, commit }, scan };
}

const reviewOf = (origin: Origin, scan: Scan) => ({
  ...origin,
  license: scan.license,
  skills: scan.skills.map((s) => ({ key: itemId(origin, s), name: s.name, description: s.description, files: s.files.map((f) => f.path), scripts: s.scripts, network: s.network, tools: s.tools })),
});

export interface AddInput { on: string[]; off: string[]; from?: string; yes: boolean; reviewToken?: string; group?: string }

export async function add(os: Os, i: AddInput, net: Net = githubNet) {
  const { home } = resolvePaths(os);
  if (!i.on.length && !i.off.length && !i.from) throw needsInput("--on <key>, --off <key> or --from <folder or repository>", "see keys with: loadout ai catalog");
  const rows = await listChoices(os);
  const all = await catalogRows(os);
  const unknown = [...i.on, ...i.off].filter((k) => !all.some((r) => r.key === k));
  if (unknown.length) throw new AiError("unknown_key", `no add-on with key ${unknown.join(", ")}`, "see keys with: loadout ai catalog");
  const both = i.on.filter((k) => i.off.includes(k));
  if (both.length) throw usage(`both on and off: ${both.join(", ")}`, "name each key once");

  const turnOn = i.on.filter((k) => !all.find((r) => r.key === k)!.on);
  const turnOff = i.off.filter((k) => all.find((r) => r.key === k)!.on);
  const wanted = rows.map((r) => ({
    ...r,
    on: turnOn.includes(r.key) ? true : turnOff.includes(r.key) ? false : r.was,
    children: r.children?.map((k) => ({ ...k, on: turnOn.includes(r.key) ? true : k.on })),
  }));
  const plan: Plan = planChanges(wanted);
  // The user's own items are not choice rows; their off list is the catalog's.
  const hiddenOn = turnOn.filter((k) => !rows.some((r) => r.key === k));
  const hiddenOff = turnOff.filter((k) => !rows.some((r) => r.key === k));
  const before = new Set((await readControls(home)).catalogOff ?? []);
  if (plan.catalog || hiddenOn.length || hiddenOff.length) {
    const off = new Set(plan.catalog?.off ?? [...before]);
    for (const k of before) if (!rows.some((r) => r.key === k)) off.add(k);
    for (const k of hiddenOn) off.delete(k);
    for (const k of hiddenOff) off.add(k);
    plan.catalog = { off: [...off], added: [...(plan.catalog?.added ?? []), ...hiddenOn], removed: [...(plan.catalog?.removed ?? []), ...hiddenOff] };
  }

  const source = i.from ? await readFrom(os, i.from, net) : undefined;
  const states = source ? await Promise.all(source.scan.skills.map((s) => stateOf(os, source.origin, s))) : [];
  const newSkills = states.filter((s) => s === "new").length;
  const shown = {
    on: turnOn,
    off: turnOff,
    warnings: all.filter((r) => turnOn.includes(r.key) && r.warn).map((r) => `${r.key}: ${r.warn}`),
  };

  if (!i.yes) {
    const out = { changed: false, plan: shown };
    if (!source) return out;
    const review = reviewOf(source.origin, source.scan);
    return "repo" in source.origin ? { ...out, review, review_token: await createToken(home, "review", source.origin) } : { ...out, review };
  }
  // Applying a repository trusts what it installs, so anything not both on disk and already trusted needs the review.
  const trusted = new Set((await readControls(home)).trusted);
  const unreviewed = !!source && source.scan.skills.some((s, n) => states[n] !== "same" || !trusted.has(itemId(source.origin, s)));
  if (source && "repo" in source.origin && unreviewed) {
    if (!i.reviewToken) throw needsInput("--review-token", "call add --from without --yes, show the user the review, then pass its review_token");
    const t = await takeToken(home, "review", i.reviewToken, source.origin);
    if (t === "changed" || t === "expired") throw new AiError("review_stale", t === "changed" ? "the repository is not the one that was reviewed" : "the review token expired", "fetch a new review and ask the user again");
    if (t !== "ok") throw new AiError("bad_token", "unknown or already used review token", "call add --from without --yes for a new one");
  }

  if (!turnOn.length && !turnOff.length && !newSkills) return { changed: false, plan: shown };

  const done = await applyChanges(os, plan);
  let items: string[] = [];
  const errors = [...done.errors];
  if (source && !errors.length) {
    try {
      const r = await installFound(os, source.scan, source.origin, true);
      items = r.fresh;
      if (items.length) {
        const off = (await readControls(home)).catalogOff;
        if (off?.some((k) => items.includes(k))) await setCatalog(home, off.filter((k) => !items.includes(k)));
      }
    } catch (e) {
      errors.push(message(e));
    }
  }
  const run = { ...done.run, ...(items.length ? { items } : {}) };
  const historyId = changedSomething(run) ? await recordRun(home, run, i.group) : undefined;
  await markSeen(home, rows.filter((r) => turnOn.includes(r.key)).map((r) => r.id));
  if (done.mismatched.length) throw new AiError("hash_mismatch", `content does not match its pin: ${done.mismatched.join(", ")}`, "it is no longer vetted: add it with --from <repository> and review it");
  if (errors.length) throw new AiError("failed", errors.join("; ").slice(0, 500), historyId ? "part of it was applied: loadout ai undo reverses that part" : "nothing was changed");
  return { changed: !!historyId, history_id: historyId, added: items, notes: done.notes };
}

const choice = (allowed: readonly string[], v: string) => {
  if (!allowed.includes(v)) throw usage(`${v} is not one of ${allowed.join(", ")}`, `use ${allowed.join(" or ")}`, "bad_value");
  return v;
};
const MODELS = ["haiku", "sonnet", "opus"] as const;
const KEYS: Record<string, { path: string; parse: (v: string) => unknown }> = {
  scout_model: { path: "scout_model", parse: (v) => choice(MODELS, v) },
  worker_model: { path: "worker_model", parse: (v) => choice(["session", ...MODELS], v) },
  big_jobs: { path: "checkpoint.mode", parse: (v) => (choice(["ask", "always"], v) === "always" ? "auto_approve" : "ask") },
  spend_cap: {
    path: "spend_cap",
    parse: (v) => {
      if (v === "none") return v;
      const n = Number(v);
      if (!v.trim() || !Number.isFinite(n) || n < 0 || n > 100_000) throw usage(`${v} is not a monthly dollar amount`, "a number such as 10, or none", "bad_value");
      return n;
    },
  },
  update_notice: { path: "updates.notice", parse: (v) => choice(["yes", "no"], v) === "yes" },
  stack: { path: "stack", parse: (v) => v.slice(0, 200) },
  companions: { path: "companions", parse: (v) => (v === "none" ? [] : v.split(",").map((x) => x.trim()).filter(Boolean)) },
};

// Kept in this month's ledger, not in the settings: it ends with the month.
const IGNORE = "ignore_spend_cap";
async function setIgnoreCap(home: string, value: string | undefined, group?: string) {
  if (value === undefined) throw needsInput(`a value for ${IGNORE}`, "yes or no");
  const next = choice(["yes", "no"], value) === "yes";
  const before = (await readLedger(home)).ignore;
  if (before === next) return { changed: false, key: IGNORE, value };
  await setIgnore(home, next);
  return { changed: true, key: IGNORE, value, history_id: await recordRun(home, { set: { path: IGNORE, before } }, group) };
}

export async function set(os: Os, key: string | undefined, value: string | undefined, group?: string) {
  const { home } = resolvePaths(os);
  const hint = `keys: ${[...Object.keys(KEYS), IGNORE].join(", ")}`;
  if (!key) throw needsInput("a key", hint);
  if (key === IGNORE) return setIgnoreCap(home, value, group);
  const spec = Object.hasOwn(KEYS, key) ? KEYS[key]! : undefined;
  if (!spec) throw usage(`unknown key ${key}`, hint, "unknown_key");
  if (value === undefined) throw needsInput(`a value for ${key}`, hint);
  const next = spec.parse(value);
  const { settings } = await loadSettings(home);
  const now = spec.path.split(".").reduce<any>((o, k) => o?.[k], settings);
  if (JSON.stringify(now) === JSON.stringify(next)) return { changed: false, key, value: next };
  const before = await rawSetting(home, spec.path);
  const r = await setRaw(home, spec.path, next);
  if (!r.ok) throw new AiError("bad_value", r.error, hint);
  return { changed: true, key, value: next, history_id: await recordRun(home, { set: { path: spec.path, before } }, group) };
}

const label = (runs: Run[]) => {
  const what = (r: Run) => (r.fix ? "repair" : r.update ? `update to ${r.update.to}` : r.set ? `set ${r.set.path}` : [...r.adopted, ...(r.catalog?.added ?? []), ...(r.items ?? [])].map((k) => `+${k}`).concat([...r.undone, ...(r.catalog?.removed ?? [])].map((k) => `-${k}`)).join(" ") || "change");
  return runs.length === 1 ? what(runs[0]!).slice(0, 200) : `${runs.length} changes`;
};

export async function undo(os: Os, o: { list: boolean; id?: string }, deps: UndoDeps = {}) {
  const { home } = resolvePaths(os);
  const all = await groups(home);
  if (o.list) return { changed: false, entries: all.map((g) => ({ id: g.id, at: g.at, changes: g.runs.length, label: label(g.runs) })) };
  const target = o.id ? all.find((g) => g.id === o.id) : all.at(-1);
  if (o.id && !target) throw new AiError("unknown_id", `no history entry ${o.id}`, "see them with: loadout ai undo --list");
  if (!target) return { changed: false };
  const done = await undoGroup(os, target, deps);
  if (done.errors.length) throw new AiError("failed", done.errors.join("; ").slice(0, 500), `${done.undone} of ${target.runs.length} changes were reversed; fix the cause and call undo again`);
  return { changed: true, undone: target.id, changes: done.undone, notes: done.notes };
}
