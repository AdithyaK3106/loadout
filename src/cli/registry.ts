import { uninstallCmd, uninstalledChecks } from "./uninstall";
import { installAgy, uninstallAgy } from "../core/agy/install";
import { npmGuard } from "../core/install/npm";
import { dirname, join } from "node:path";
import { chmod } from "node:fs/promises";
import { type Check, doctor, worst } from "../core/install/doctor";
import { type Repair, repairs } from "../core/install/fix";
import { install } from "../core/install/install";
import { registryDirFor } from "../core/registry/dirs";
import { exportBundle, importBundle } from "../core/library/bundle";
import { memoGet, syncItem, verifyLibrary } from "../core/library/fetch";
import { type Os, realOs, resolvePaths } from "../platform/paths";
import { writeRegistryFiles, itemSource, runsInline, hashSource } from "../core/registry/lock";
import { loadRegistry, userItemsDir } from "../core/registry/load";

const out = (s: string) => process.stdout.write(`${s}\n`);
import { seedCards } from "../core/cards/store";
import { readControls, selected } from "../core/controls";
const errOut = (s: string) => process.stderr.write(`${s}\n`);

// `loadout registry build | validate | list [--type t]`. Items come from LOADOUT_REGISTRY_DIR, else <home>/registry/items, else the repo copy.
export async function registryCmd(args: string[], os: Os = realOs()): Promise<number> {
  const { home } = resolvePaths(os);
  const dir = registryDirFor(os, home);
  const reg = await loadRegistry(dir, userItemsDir(home));
  const cmd = args[0];
  if (cmd === "list") for (const w of reg.warnings) errOut(`registry: ${w}`);
  if (cmd === "validate" || cmd === "build") {
    for (const w of reg.warnings) errOut(`registry: ${w}`);
    if (reg.warnings.length) return 2; // K4: build writes nothing from a registry with warnings
    if (cmd === "validate") {
      out(`ok: ${reg.items.size} items`);
      return 0;
    }
    const lock = await writeRegistryFiles(home, reg);
    for (const [id, e] of Object.entries(lock.items)) {
      const item = reg.items.get(id)!;
      const src = itemSource(home, item)!;
      if (e.sha256 !== null || (await runsInline(item, src))) continue;
      if ((await hashSource(src)) === null) errOut(`registry: ${id} has no library content yet; it will not activate until it is fetched and the lock is rebuilt`);
      else errOut(`registry: ${id} differs from its pin and from what was fetched, so it will not activate; restore or remove ${src}, or run loadout library sync if it is just behind a pin`);
    }
    out(`built: ${Object.values(lock.items).filter((e) => e.sha256 !== null).length} locked of ${reg.items.size} items, index ${reg.index.length} entries`);
    const seeded = await seedCards(home, reg.items, join(dirname(dir), "cards"));
    if (seeded.length) out(`skill cards installed: ${seeded.length}`);
    return 0;
  }
  if (cmd === "list") {
    const t = args[1] === "--type" ? args[2] : undefined;
    if (args[1] && (args[1] !== "--type" || !t)) return usage();
    for (const i of [...reg.items.values()].filter((i) => !t || i.type === t)) out(`${i.id}\t${i.type}\t${i.tier}\t${i.summary}`);
    return 0;
  }
  return usage();
}

function usage(): number {
  errOut("usage: loadout registry build | validate | list [--type <type>]");
  return 2;
}

// `loadout library sync [ids…] | verify`. Exit 0 ok, 2 usage, 3 verify found differences, 5 network, 1 other errors.
export async function libraryCmd(args: string[], os: Os = realOs()): Promise<number> {
  const { home } = resolvePaths(os);
  const reg = await loadRegistry(registryDirFor(os, home), userItemsDir(home));
  for (const w of reg.warnings) errOut(`registry: ${w}`);
  if (args[0] === "verify" && args.length === 1) {
    const r = await verifyLibrary(home, reg);
    for (const x of r) out(`${x.status}\t${x.id}`);
    return r.some((x) => x.status !== "match") ? 3 : 0;
  }
  if (args[0] === "sync") {
    const ids = args.slice(1);
    const unknown = ids.filter((id) => !reg.items.has(id));
    if (unknown.length) {
      errOut(`unknown item: ${unknown.join(", ")}`);
      return 2;
    }
    const controls = await readControls(home);
    const items = ids.length ? ids.map((id) => reg.items.get(id)!) : [...reg.items.values()].filter((i) => selected(controls, i));
    // Exit priority: 5 network, then 1 other error, then 3 differences. A network failure stops the run.
    let code = 0;
    const rank = (c: number) => ({ 0: 0, 3: 1, 1: 2, 5: 3 })[c] ?? 2;
    const set = (c: number) => (code = rank(c) > rank(code) ? c : code);
    const get = memoGet(); // items from one repo@commit share one download
    for (const it of items) {
      try {
        const s = await syncItem(home, it, { base: os.env.LOADOUT_TARBALL_BASE, get });
        if (s !== "no-source") out(`${s}\t${it.id}`);
        if (s === "exists-different") set(3);
      } catch (e) {
        errOut(`${it.id}: ${e instanceof Error ? e.message : e}`);
        const net = (e as { code?: string }).code === "LO-506";
        set(net ? 5 : 1);
        if (net) break;
      }
    }
    if (code === 0) out("next: loadout registry build");
    return code;
  }
  if ((args[0] === "export" || args[0] === "import") && args.length === 2) {
    try {
      if (args[0] === "export") {
        const r = await exportBundle(home, reg, args[1]!);
        for (const id of r.exported) out(`exported\t${id}`);
        for (const s of r.skipped) out(`skipped\t${s.id}\t${s.reason}`);
        return r.skipped.length ? 3 : 0;
      }
      const r = await importBundle(home, reg, args[1]!);
      for (const x of r) out(`${x.status}\t${x.id}${x.reason ? `\t${x.reason}` : ""}`);
      if (r.some((x) => x.status === "imported")) out("next: loadout registry build");
      return r.some((x) => x.status === "skipped" || x.status === "exists-different") ? 3 : 0;
    } catch (e) {
      errOut(e instanceof Error ? e.message : String(e));
      return 1;
    }
  }
  errOut("usage: loadout library sync [ids…] | verify | export <file> | import <file>");
  return 2;
}

const flag = (args: string[], f: string) => args.includes(f);

// SIMPLIFY §7: install asks nothing; it gets the pinned content and builds the list, and a failure there is not a failed install.
async function content(os: Os): Promise<void> {
  try {
    await quiet(() => libraryCmd(["sync"], os));
    await quiet(() => registryCmd(["build"], os));
  } catch {
    out("some add-on content was not fetched (offline?): your AI can repair it later (loadout ai fix)");
  }
}

// `loadout install [--dry-run] [--allow-tools] [--statusline] | uninstall (see cli/uninstall.ts) | doctor [--json] [--fix | --uninstalled]`
// `doctor --fix`: loadout's own files are repaired without asking; whatever touches the user's things is only listed.
// The command helpers print to stdout and return an exit code: a repair must not corrupt `doctor --json`, and nonzero is a failure.
export async function quiet(run: () => Promise<number>): Promise<void> {
  const w = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const code = await run();
    if (code !== 0) throw new Error(`exit ${code}`);
  } finally {
    process.stdout.write = w;
  }
}
async function fixAll(checks: Check[], os: Os): Promise<Check[]> {
  const { home } = resolvePaths(os);
  const steps: Record<Repair, () => Promise<unknown>> = {
    install: () => install({ os, log: () => {} }),
    "install antigravity": () => installAgy({ os }),
    "registry build": () => quiet(() => registryCmd(["build"], os)),
    "library sync": () => quiet(() => libraryCmd(["sync"], os)),
    chmod: () => chmod(home, 0o700),
  };
  // A second round: a repair can create what the next check looks at (the data folder). Each repair runs once.
  const done = new Set<Repair>();
  for (let round = 0; round < 2; round++) {
    for (const r of repairs(checks).todo.filter((x) => !done.has(x))) {
      done.add(r);
      try {
        await steps[r]();
        errOut(`fixed: ${r}`);
      } catch (e) {
        errOut(`could not fix (${r}): ${e instanceof Error ? e.message : e}`);
      }
    }
    checks = await doctor({ os });
  }
  const { manual } = repairs(checks);
  if (manual.length) errOut(`needs you: ${manual.map((c) => `${c.name} (${c.fix ?? c.detail})`).join("; ")}`);
  return checks;
}

// Antigravity is installed on its own: nothing of Claude Code is read or changed.
async function agentCmd(cmd: string, args: string[], os: Os): Promise<number> {
  if (!["--agent antigravity", "--agent antigravity --statusline"].includes(args.join(" ")) || cmd === "doctor" || (cmd === "uninstall" && args.includes("--statusline"))) {
    errOut("usage: loadout install --agent antigravity [--statusline] | loadout uninstall --agent antigravity");
    return 2;
  }
  try {
    if (cmd === "uninstall") {
      out((await uninstallAgy({ os })) ? "removed the loadout plugin from Antigravity" : "nothing to uninstall: loadout is not in Antigravity");
      return 0;
    }
    const npm = npmGuard("install", process.execPath);
    if (npm) {
      errOut(npm);
      return 2;
    }
    await installAgy({ os, statusline: args.includes("--statusline"), log: out });
    return 0;
  } catch (e) {
    errOut(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

export async function installCmd(cmd: string, args: string[], os: Os = realOs()): Promise<number> {
  if (args.includes("--agent")) return agentCmd(cmd, args, os);
  if (cmd === "uninstall") return uninstallCmd(args, os);
  const known = { install: ["--dry-run", "--allow-tools", "--statusline"], doctor: ["--json", "--fix", "--uninstalled"] }[cmd] ?? [];
  const bad = args.filter((a) => !known.includes(a));
  if (bad.length) {
    errOut(`unknown option: ${bad.join(", ")}`);
    return 2;
  }
  try {
    if (cmd === "install") {
      const npm = npmGuard("install", process.execPath);
      if (npm) {
        errOut(npm);
        return 2;
      }
      await install({ os, dryRun: flag(args, "--dry-run"), allowTools: flag(args, "--allow-tools"), statusline: flag(args, "--statusline"), log: out });
      if (!flag(args, "--dry-run")) await content(os);
      out('done. Restart Claude Code sessions, then ask Claude to "set up loadout".');
      return 0;
    }
    let checks = flag(args, "--uninstalled") ? await uninstalledChecks(os) : await doctor({ os });
    if (flag(args, "--fix") && !flag(args, "--uninstalled")) checks = await fixAll(checks, os);
    if (flag(args, "--json")) out(JSON.stringify(checks, null, 2));
    else for (const c of checks) out(`${{ ok: "ok  ", warn: "warn", fail: "FAIL" }[c.status]}  ${c.name}: ${c.detail}${c.fix ? `  (${c.fix})` : ""}`);
    return worst(checks) === "fail" ? 1 : 0;
  } catch (e) {
    errOut(e instanceof Error ? e.message : String(e));
    return (e as { code?: string }).code === "LO-503" ? 4 : 1;
  }
}
