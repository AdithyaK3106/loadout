import { checkMigratable, listPlugins, migratePlugin, restorePlugin } from "../core/plugins/migrate";
import { projectRoot, realOs, resolvePaths } from "../platform/paths";

const out = (s: string) => process.stdout.write(`${s}\n`);
const USAGE = "usage: loadout plugins list | migrate <name@marketplace>... [--yes] [--force] | restore <name@marketplace>...\n";

// Without --yes, migrate only shows what it would do.
export async function pluginsCmd(args: string[]): Promise<number> {
  const os = realOs();
  const paths = resolvePaths(os);
  const [sub, ...rest] = args;
  const yes = rest.includes("--yes");
  const force = rest.includes("--force");
  const keys = rest.filter((a) => !a.startsWith("--"));
  const unknown = rest.filter((a) => a.startsWith("--") && !["--yes", "--force"].includes(a));
  if (unknown.length) return (process.stderr.write(`unknown option: ${unknown.join(", ")}\n${USAGE}`), 2);
  try {
    if (sub === "list") {
      const all = await listPlugins(paths, await projectRoot(paths.project, paths.claude));
      const mine = new Set((await listPlugins(paths)).map((p) => p.key));
      if (!all.length) out("no plugins are listed in your settings");
      for (const p of all) out(`${p.enabled ? "on " : "off"}  ${p.key}  ${p.skills.length} skill(s)${mine.has(p.key) ? "" : "  (project settings: cannot be migrated)"}${p.synced ? "  (claude.ai account)" : ""}${p.extras.length ? `  also: ${p.extras.join(", ")}` : ""}`);
      return 0;
    }
    if ((sub === "migrate" || sub === "restore") && keys.length) {
      if (sub === "migrate" && !yes) {
        for (const k of keys) {
          try {
            const { info, ids } = await checkMigratable(paths, k, { force });
            out(`${k}: would copy ${ids.length} skill(s) into the loadout library and switch ${info.synced ? "it off in your local settings (your claude.ai account is not changed)" : "the plugin off"}`);
          } catch (e) {
            out(`${k}: would not work: ${(e as Error).message.replace(/^LO-\d+ \w+: /, "")}`);
          }
        }
        out("nothing changed. Add --yes to do it; `loadout plugins restore <name>` undoes it.");
        return 0;
      }
      let failed = 0;
      for (const k of keys) {
        try {
          if (sub === "migrate") {
            const r = await migratePlugin(paths, os, k, { force });
            out(`${k}: ${r.items.length} skill(s) moved to the library and the original switched off. Restart Claude Code sessions to pick it up.`);
          } else {
            const r = await restorePlugin(paths, os, k);
            out(`${k}: ${r.removed.length} item(s) removed from the library${r.synced ? "; switch the plugin back on in claude.ai if you turned it off" : ", plugin switched back on"}`);
          }
        } catch (e) {
          failed++;
          process.stderr.write(`${k}: ${(e as Error).message.replace(/^LO-\d+ \w+: /, "")}\n`);
        }
      }
      return failed ? 1 : 0;
    }
  } catch (e) {
    process.stderr.write(`loadout: ${(e as Error).message.replace(/^LO-\d+ \w+: /, "")}\n`);
    return 1;
  }
  process.stderr.write(USAGE);
  return 2;
}
