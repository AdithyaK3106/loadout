import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Choice, listChoices } from "../core/add/choices";
import { pick, type Tty } from "../core/add/picker";
import { markSeen } from "../core/add/seen";
import { setCatalog } from "../core/controls";
import { syncItem } from "../core/library/fetch";
import { migratePlugin, restorePlugin } from "../core/plugins/migrate";
import { adoptSkill } from "../core/plugins/skills";
import { registryDirFor } from "../core/registry/dirs";
import { loadRegistry, userItemsDir } from "../core/registry/load";
import { writeRegistryFiles } from "../core/registry/lock";
import { setSetting, settingsFile } from "../core/settings";
import { type Os, projectRoot, realOs, resolvePaths } from "../platform/paths";
import { openTty } from "../platform/tty";

const out = (s: string) => process.stdout.write(`${s}\n`);
const errOut = (s: string) => process.stderr.write(`${s}\n`);
const USAGE = "usage: loadout add [--list] | add <name>... --yes [--force]";
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^LO-\d+ \w+: /, "");

interface Plan { adopt: Choice[]; undo: Choice[]; catalog?: { off: string[]; added: string[]; removed: string[] } }

const ticked = (c: Choice) => (c.children ? c.children.filter((k) => k.on).map((k) => k.id) : []);

// What differs between the ticks and what loadout manages today. A changed set of skills in an adopted plugin is undone, then adopted again.
export function planChanges(rows: Choice[]): Plan {
  const plan: Plan = { adopt: [], undo: [] };
  for (const c of rows) {
    if (c.kind === "catalog") continue;
    const redo = c.on && c.was && c.kind === "plugin" && !!c.children && ticked(c).join() !== [...c.wasSkills].sort().join();
    if (c.was && (!c.on || redo)) plan.undo.push(c);
    if (c.on && (!c.was || redo)) plan.adopt.push(c);
  }
  const cat = rows.filter((c) => c.kind === "catalog");
  const added = cat.filter((c) => c.on && !c.was).map((c) => c.key);
  const removed = cat.filter((c) => !c.on && c.was).map((c) => c.key);
  if (added.length || removed.length) plan.catalog = { off: cat.filter((c) => !c.on).map((c) => c.key), added, removed };
  return plan;
}

function summary(p: Plan): string[] {
  const lines: string[] = [];
  for (const c of p.undo) lines.push(`undo   ${c.label}`);
  for (const c of p.adopt) {
    lines.push(`adopt  ${c.label}${c.warn ? `  (${c.warn})` : ""}`);
    const off = c.children?.filter((k) => !k.on) ?? [];
    if (off.length) lines.push(`       ${off.length} unticked skill(s) of ${c.label} become unavailable: the whole plugin is switched off`);
  }
  if (p.catalog?.added.length) lines.push(`catalog: add ${p.catalog.added.join(", ")}`);
  if (p.catalog?.removed.length) lines.push(`catalog: stop using ${p.catalog.removed.join(", ")}`);
  return lines;
}

async function backup(os: Os, now: Date): Promise<void> {
  const { home, claude, project } = resolvePaths(os);
  const dir = join(home, "backups", `add-${now.toISOString().replace(/[:.]/g, "-")}`);
  const files = [["settings.json", join(claude, "settings.json")], ["project-settings.local.json", join(await projectRoot(project, claude), ".claude", "settings.local.json")]] as const;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const [name, file] of files) await copyFile(file, join(dir, name)).catch(() => {});
}

// Each item on its own: one that fails is reported and left as it was, the rest go on.
export async function applyChanges(os: Os, p: Plan): Promise<{ failed: number; adopted: number }> {
  const paths = resolvePaths(os);
  let failed = 0;
  let adopted = 0;
  const attempt = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      return true;
    } catch (e) {
      failed++;
      errOut(`${label}: ${message(e)}`);
      return false;
    }
  };
  if (p.undo.length || p.adopt.length) await backup(os, new Date());
  const stuck = new Set<string>();
  for (const c of p.undo) {
    const ok = await attempt(c.label, async () => {
      if ((await restorePlugin(paths, os, c.key)).synced) out(`${c.label}: loadout's copies are gone; switch it back on in claude.ai`);
    });
    if (!ok) stuck.add(c.key);
  }
  // Adopting again over a failed undo would orphan the earlier copies.
  for (const c of p.adopt.filter((a) => !stuck.has(a.key))) {
    const ok = await attempt(c.label, async () => {
      // The user saw what it loses on the screen (or passed --force).
      if (c.kind === "plugin") await migratePlugin(paths, os, c.key, { force: true, off: true, ...(c.children ? { skills: ticked(c) } : {}) });
      else if (c.kind === "skill" && c.skill) await adoptSkill(paths, os, c.skill);
    });
    if (ok) adopted++;
  }
  if (p.catalog) {
    const off = p.catalog.off;
    await attempt("catalog", () => setCatalog(paths.home, off));
    const reg = await loadRegistry(registryDirFor(os, paths.home), userItemsDir(paths.home));
    for (const id of p.catalog.added) {
      const item = reg.items.get(id);
      if (item?.source) await attempt(id, () => syncItem(paths.home, item, { base: os.env.LOADOUT_TARBALL_BASE }));
    }
    await attempt("registry", async () => writeRegistryFiles(paths.home, await loadRegistry(registryDirFor(os, paths.home), userItemsDir(paths.home))));
  }
  if (adopted) await routeAutomatically(paths.home);
  return { failed, adopted };
}

// A moved skill is only found when prompts are routed. A choice the user made themself stands.
async function routeAutomatically(home: string): Promise<void> {
  const text = await Bun.file(settingsFile(home)).text().catch(() => "");
  let mine: unknown;
  try {
    mine = (Bun.YAML.parse(text || "{}") as { routing?: { default?: unknown } } | null)?.routing?.default;
  } catch {
    return;
  }
  if (mine !== undefined) {
    if (mine === "raw") out('routing stays "raw": moved skills are used only on /load prompts');
    return;
  }
  if ((await setSetting(home, "routing.default", "auto")).ok) out('routing is now "auto", so moved skills are found. To route only /load prompts: loadout config set routing.default raw');
}

async function named(os: Os, names: string[], force: boolean): Promise<number> {
  const rows = await listChoices(os);
  let failed = 0;
  const wanted: Choice[] = [];
  for (const n of names) {
    const hits = rows.filter((r) => r.label === n || r.key === n);
    if (hits.length !== 1) errOut(hits.length ? `${n}: more than one match, use one of: ${hits.map((h) => h.key).join(", ")}` : `${n}: not found (loadout add --list)`);
    else if (hits[0]!.extras && !force) errOut(`${n}: ${hits[0]!.warn} (add --force to adopt it anyway)`);
    else {
      wanted.push(hits[0]!);
      continue;
    }
    failed++;
  }
  const on = new Set(wanted.map((w) => w.id));
  const plan = planChanges(rows.map((r) => ({ ...r, on: on.has(r.id) ? true : r.was, children: r.children?.map((k) => ({ ...k, on: on.has(r.id) && !r.was ? true : k.on })) })));
  const done = await applyChanges(os, plan);
  await markSeen(resolvePaths(os).home, wanted.map((w) => w.id));
  return failed || done.failed ? 1 : 0;
}

export async function addCmd(args: string[], os: Os = realOs(), open: () => Tty | undefined = openTty): Promise<number> {
  const flags = args.filter((a) => a.startsWith("--"));
  const names = args.filter((a) => !a.startsWith("--"));
  const bad = flags.filter((f) => !["--list", "--yes", "--force"].includes(f));
  if (bad.length || (names.length && !flags.includes("--yes"))) return errOut(USAGE), 2;
  try {
    if (flags.includes("--list")) return out(JSON.stringify((await listChoices(os)).map(({ id, group, label, note, warn, on, was }) => ({ id, group, label, note, warn, proposed: on, managed: was })), null, 2)), 0;
    if (names.length) return await named(os, names, flags.includes("--force"));
    const tty = open();
    if (!tty) return out('no terminal to ask in: run "loadout add" in a terminal (nothing was changed)'), 0;
    try {
      const rows = await listChoices(os);
      const picked = (await pick(rows, tty)) as Choice[] | undefined;
      if (!picked) return out("nothing changed"), 0;
      const plan = planChanges(picked);
      const lines = summary(plan);
      if (lines.length) {
        tty.write(`\r\n${lines.join("\r\n")}\r\nApply? [y/N] `);
        const answer = await tty.next();
        tty.write("\r\n");
        if (answer !== "y" && answer !== "Y") return out("nothing changed"), 0;
      }
      tty.close(); // downloads and messages below are ordinary output
      const done = await applyChanges(os, plan);
      await markSeen(resolvePaths(os).home, picked.map((c) => c.id));
      out(lines.length ? `done${done.failed ? `, ${done.failed} failed` : ""}. Restart Claude Code sessions to pick it up.` : "nothing to change");
      return done.failed ? 1 : 0;
    } finally {
      tty.close();
    }
  } catch (e) {
    errOut(`loadout: ${message(e)}`);
    return 1;
  }
}
