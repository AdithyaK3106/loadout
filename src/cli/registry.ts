import { dirname, join } from "node:path";
import { doctor, worst } from "../core/install/doctor";
import { install, uninstall } from "../core/install/install";
import { registryDirFor } from "../core/registry/dirs";
import { exportBundle, importBundle } from "../core/library/bundle";
import { syncItem, verifyLibrary } from "../core/library/fetch";
import { type Os, realOs, resolvePaths } from "../platform/paths";
import { writeRegistryFiles, itemSource, runsInline } from "../core/registry/lock";
import { loadRegistry, userItemsDir } from "../core/registry/load";

const out = (s: string) => process.stdout.write(`${s}\n`);
import { seedCards } from "../core/cards/store";
import { addCmd } from "./add";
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
      if (e.sha256 === null && !(await runsInline(item, itemSource(home, item)!))) errOut(`registry: ${id} has no library content yet; it will not activate until it is fetched and the lock is rebuilt`);
    }
    out(`built: ${Object.keys(lock.items).length} locked of ${reg.items.size} items, index ${reg.index.length} entries`);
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
    for (const it of items) {
      try {
        const s = await syncItem(home, it, { base: os.env.LOADOUT_TARBALL_BASE });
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

// Install ends with the picker; with nobody to ask it only says what to run.
export async function afterInstall(args: string[], os: Os, add: (args: string[], os: Os) => Promise<number> = addCmd): Promise<void> {
  if (!flag(args, "--no-add") && !flag(args, "--dry-run")) await add([], os);
}

// `loadout install [--dry-run] [--allow-tools] [--no-add] | uninstall [--remove-data --yes] | doctor [--json]`
export async function installCmd(cmd: string, args: string[], os: Os = realOs()): Promise<number> {
  const known = { install: ["--dry-run", "--allow-tools", "--statusline", "--no-add"], uninstall: ["--remove-data", "--yes"], doctor: ["--json"] }[cmd] ?? [];
  const bad = args.filter((a) => !known.includes(a));
  if (bad.length) {
    errOut(`unknown option: ${bad.join(", ")}`);
    return 2;
  }
  try {
    if (cmd === "install") {
      await install({ os, dryRun: flag(args, "--dry-run"), allowTools: flag(args, "--allow-tools"), statusline: flag(args, "--statusline"), log: out });
      await afterInstall(args, os);
      return 0;
    }
    if (cmd === "uninstall") {
      if (flag(args, "--remove-data") && !flag(args, "--yes")) {
        errOut("--remove-data deletes the whole data folder (library, state, logs); add --yes to confirm");
        return 2;
      }
      await uninstall({ os, removeData: flag(args, "--remove-data"), log: out });
      return 0;
    }
    const checks = await doctor({ os });
    if (flag(args, "--json")) out(JSON.stringify(checks, null, 2));
    else for (const c of checks) out(`${{ ok: "ok  ", warn: "warn", fail: "FAIL" }[c.status]}  ${c.name}: ${c.detail}${c.fix ? `  (${c.fix})` : ""}`);
    return worst(checks) === "fail" ? 1 : 0;
  } catch (e) {
    errOut(e instanceof Error ? e.message : String(e));
    return (e as { code?: string }).code === "LO-503" ? 4 : 1;
  }
}
