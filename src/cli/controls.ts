import { isOff, readControls, setOff, setPin, setTrust } from "../core/controls";
import { realOs, resolvePaths } from "../platform/paths";

const USAGE = "usage: loadout off|on [--project] | loadout pin|unpin <id> [--project] | loadout trust|untrust <id>\n";
const ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;

export async function controlsCmd(cmd: string, args: string[]): Promise<number> {
  const project = args.includes("--project");
  const rest = args.filter((a) => a !== "--project");
  const { home, project: dir } = resolvePaths(realOs());
  const out = (s: string) => process.stdout.write(`${s}\n`);
  const scope = project ? `for ${dir}` : "everywhere";
  try {
    if (cmd === "off" || cmd === "on") {
      if (rest.length) return (process.stderr.write(USAGE), 2);
      await setOff(home, project ? dir : null, cmd === "off");
      const still = cmd === "on" && isOff(await readControls(home), dir);
      out(cmd === "off" ? `loadout routing is off ${scope}` : still ? `${scope === "everywhere" ? "global" : "project"} switch cleared, but routing is still off: run \`loadout on\` (everywhere) too` : `loadout routing is on ${scope}`);
      return 0;
    }
    const id = rest[0];
    if (!id || rest.length !== 1 || !ID.test(id)) return (process.stderr.write(USAGE), 2);
    if (cmd === "pin" || cmd === "unpin") {
      await setPin(home, id, project ? dir : null, cmd === "pin");
      out(`${cmd === "pin" ? "pinned" : "unpinned"} ${id} ${scope}`);
      return 0;
    }
    if (project) return (process.stderr.write("trust is global: drop --project\n"), 2);
    await setTrust(home, id, cmd === "trust");
    out(`${cmd === "trust" ? "trusted" : "no longer trusted"}: ${id}`);
    return 0;
  } catch (e) {
    process.stderr.write(`loadout: ${e instanceof Error ? e.message : e}\n`);
    return 1;
  }
}
