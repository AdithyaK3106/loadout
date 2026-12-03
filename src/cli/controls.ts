import { isOff, readControls, setOff } from "../core/controls";
import { realOs, resolvePaths } from "../platform/paths";

const USAGE = "usage: loadout off|on [--project]\n";

export async function controlsCmd(cmd: string, args: string[]): Promise<number> {
  const project = args.includes("--project");
  const rest = args.filter((a) => a !== "--project");
  const { home, project: dir } = resolvePaths(realOs());
  const out = (s: string) => process.stdout.write(`${s}\n`);
  const scope = project ? `for ${dir}` : "everywhere";
  try {
    if (rest.length) return (process.stderr.write(USAGE), 2);
    await setOff(home, project ? dir : null, cmd === "off");
    const still = cmd === "on" && isOff(await readControls(home), dir);
    out(cmd === "off" ? `loadout routing is off ${scope}` : still ? `${scope === "everywhere" ? "global" : "project"} switch cleared, but routing is still off: run \`loadout on\` (everywhere) too` : `loadout routing is on ${scope}`);
    return 0;
  } catch (e) {
    process.stderr.write(`loadout: ${e instanceof Error ? e.message : e}\n`);
    return 1;
  }
}
