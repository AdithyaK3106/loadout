import { checkMigratable, listPlugins, migratePlugin, restorePlugin, SYNCED_SKILLS } from "../core/plugins/migrate";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { realOs, resolvePaths, samePath } from "../platform/paths";

const out = (s: string) => process.stdout.write(`${s}\n`);
const USAGE = "usage: loadout plugins list | migrate <name@marketplace>... [--yes] [--force] | restore <name@marketplace>...\n";

// The project root: the nearest folder up from `start` with its own .claude folder (not the user's), else `start`.
async function projectRoot(start: string, claude: string): Promise<string> {
  for (let d = start; ; d = dirname(d)) {
    const c = join(d, ".claude");
    if (!samePath(c, claude) && (await stat(c).then((x) => x.isDirectory(), () => false))) return d;
    if (dirname(d) === d) return start;
  }
}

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
            out(`${k}: would copy ${ids.length} skill(s) into the loadout library and ${info.synced ? "ask you to switch the plugin off in claude.ai (it comes from your account)" : "switch the plugin off"}`);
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
            const sk = k.endsWith(`@${SYNCED_SKILLS}`) ? `${SYNCED_SKILLS}:${k.split("@")[0]}` : undefined;
            out(sk
              ? `${k}: copied to the library. Now switch "${sk}" off with /skills in Claude Code (or in claude.ai), if it is not off already: until then it loads twice. Then restart Claude Code sessions.`
              : r.turnOff
              ? `${k}: ${r.items.length} skill(s) copied to the library. Now switch "${k.split("@")[0]}" off in your claude.ai plugin settings: it comes from your account, so loadout does not change it. Until then its skills load twice. Then restart Claude Code sessions.`
              : `${k}: ${r.items.length} skill(s) moved to the library, plugin switched off. Restart Claude Code sessions to pick it up.`);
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
