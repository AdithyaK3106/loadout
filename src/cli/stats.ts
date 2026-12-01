import { aggregate, formatReport, readEvents } from "../core/stats";
import { realOs, resolvePaths } from "../platform/paths";

const USAGE = "usage: loadout stats [--days N] [--json]\n";

export async function statsCmd(args: string[]): Promise<number> {
  let days = 7;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--json") json = true;
    else if (args[i] === "--days" && /^\d{1,3}$/.test(args[i + 1] ?? "")) days = Number(args[++i]);
    else return (process.stderr.write(USAGE), 2);
  }
  const { home } = resolvePaths(realOs());
  const report = aggregate(await readEvents(home, days));
  process.stdout.write(`${json ? JSON.stringify(report, null, 2) : formatReport(report, days)}\n`);
  return 0;
}
