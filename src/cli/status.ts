import { readRows, summary } from "../core/devmode";
import { catalogRows } from "../core/ai/read";
import { readManifest } from "../core/install/install";
import { loadSettings } from "../core/settings";
import { capState, readLedger } from "../core/spend";
import { startLine } from "../core/start-check";
import { type Os, realOs, resolvePaths } from "../platform/paths";

export async function devStatusCmd(args: string[], os: Os = realOs()): Promise<number> {
  if (args.some((a) => a !== "--dev")) return process.stderr.write("usage: loadout status [--dev]\n"), 2;
  if (!args.length) return statusCmd(os);
  const { home } = resolvePaths(os);
  const [rows, { settings }, ledger] = await Promise.all([readRows(home), loadSettings(home), readLedger(home)]);
  process.stdout.write(`${summary(rows, capState(ledger, settings.spend_cap))}\n`);
  return 0;
}

// Plain `loadout` (SIMPLIFY §4): file reads only, so it is as quick as the start check it reports.
export async function statusCmd(os: Os = realOs()): Promise<number> {
  const out = (s: string) => process.stdout.write(`${s}\n`);
  const { home } = resolvePaths(os);
  if (!(await readManifest(home))) return out("loadout is not installed here. Run: loadout install"), 0;
  const [rows, { settings }, ledger, broken] = await Promise.all([catalogRows(os).catch(() => []), loadSettings(home), readLedger(home), startLine(os)]);
  const on = rows.filter((r) => r.on).map((r) => r.name);
  const spend = capState(ledger, settings.spend_cap);
  out(`On: ${on.length ? on.join(", ") : "nothing"}`);
  out(`Spend this month: $${spend.spent.toFixed(2)}${spend.cap === "none" ? " (no cap)" : ` of $${spend.cap}${spend.hit ? " (routing paused)" : ""}`}`);
  out(`Check: ${broken ? broken.replace(/^\[loadout\] Broken: /, "").split(". Ask")[0] : "ok"}`);
  out('To set up or change anything, ask your AI, for example: "set up loadout".');
  return 0;
}
