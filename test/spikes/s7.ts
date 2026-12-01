import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readJsonWithBak, writeFileAtomic, writeJsonAtomic } from "../../src/platform/fsx";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { saveSession } from "./harness/fixtures";
import { aggregate, aggregateByKey, type Verdict } from "./harness/ledger";
import { claudeBin, sandboxEnv, type Sandbox } from "./harness/sandbox";
import { runSession } from "./harness/session";
import { hostProbe, type RunOutcome, type Spike } from "./harness/spike";

type Rec = Record<string, unknown>;
const ID = "lo-test@lo-mk";
const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});

export interface JudgeInput {
  afterDisable: unknown;
  afterUpdate: unknown;
  /** plugin names from the init event of the "disabled" and "updated" restarts */
  initDisabled: string[];
  initUpdated: string[];
  ghost: unknown;
  manualDisableWorks: boolean | null;
}

const item = (list: unknown): Rec | undefined => (Array.isArray(list) ? (list as Rec[]).find((x) => obj(x).id === ID) : undefined);
const has = (names: string[]) => names.some((n) => n === "lo-test" || n === ID);

// WR-09: list output that does not parse, or lacks the plugin, is a harness problem, never a recorded no-go.
export function listItem(list: unknown, step: string): Rec {
  const x = item(list);
  if (!x) throw new Error(`harness: claude plugin list (${step}) output is not JSON or lacks ${ID}`);
  return x;
}

export function judge(i: JudgeInput): RunOutcome {
  const d = item(i.afterDisable);
  const u = item(i.afterUpdate);
  const v: Record<string, Verdict> = {
    disableSurvivesRestart: d?.enabled === false && !has(i.initDisabled) ? "go" : "no-go",
    disableSurvivesUpdate: u?.enabled === false && u.version === "0.0.2" && !has(i.initUpdated) ? "go" : "no-go",
    syncedOverrideKept: i.ghost === false ? "go" : "no-go",
  };
  const notes = Object.entries(v).filter(([, x]) => x === "no-go").map(([k]) => `${k}: no-go`);
  return {
    verdict: notes.length ? "no-go" : "go",
    notes: [...notes, "account-synced (@synced) re-sync arm is not reachable in a sandbox (D-12/D-14); only the enabledPlugins side-check ran"],
    numbers: { verdicts: v, accountSync: "unreachable", manualDisableWorks: i.manualDisableWorks, afterDisable: d ?? null, afterUpdate: u ?? null, ghost: i.ghost ?? null },
  };
}

const manifest = (v: string) => ({ name: "lo-test", version: v });

async function build(sb: Sandbox, v: string): Promise<string> {
  const mk = join(sb.root, "mk");
  const pl = join(mk, "plugins", "lo-test");
  for (const d of [join(mk, ".claude-plugin"), join(pl, ".claude-plugin"), join(pl, "skills", "lo-ping")]) await mkdir(d, { recursive: true });
  await writeJsonAtomic(join(mk, ".claude-plugin", "marketplace.json"), { name: "lo-mk", owner: { name: "loadout-spike" }, plugins: [{ name: "lo-test", source: "./plugins/lo-test", version: v }] });
  await writeJsonAtomic(join(pl, ".claude-plugin", "plugin.json"), manifest(v));
  await writeFileAtomic(join(pl, "skills", "lo-ping", "SKILL.md"), "---\nname: lo-ping\ndescription: spike ping\n---\nReply pong.\n");
  return mk;
}

export const s7: Spike = {
  id: "S7",
  backupRealConfig: true,
  fallback: "guided manual steps in doctor: re-run `claude plugin disable <id>` after a plugin update; proof in numbers.perRun[*].manualDisableWorks",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, token }) {
    const os = realOs();
    const cli = async (step: string, args: string[]): Promise<unknown> => {
      const r = await runToEnd(claudeBin(), ["plugin", ...args, "--json"], { os: { ...os, cwd: sb.project }, env: sandboxEnv(sb, process.platform) });
      await writeFileAtomic(join(sb.fixtures, `cli.${step}.txt`), r.stdout + r.stderr);
      if (r.code !== 0) throw new Error(`harness: claude plugin ${args.join(" ")} failed (exit ${r.code})`);
      try {
        return JSON.parse(r.stdout);
      } catch {
        return undefined;
      }
    };
    const restart = async (label: string): Promise<string[]> => {
      const s = await runSession({ env: sandboxEnv(sb, process.platform, token), cwd: sb.project, turns: ["/list-agents"] });
      await saveSession(sb, label, s);
      if (s.timedOut) throw new Error(`harness: session timed out (${label})`);
      const last = s.results[s.results.length - 1];
      if (!last) throw new Error(`harness: no result event (${label})`);
      if (last.is_error === true) throw new Error(`harness: session is_error (${label}, ${String(last.subtype)})`);
      cost += Number(last.total_cost_usd ?? 0);
      const init = [...s.events].reverse().find((e) => e.type === "system" && e.subtype === "init");
      const plugins = obj(init).plugins;
      return Array.isArray(plugins) ? plugins.map((p) => String(obj(p).name)) : [];
    };
    const list = async (step: string): Promise<unknown> => {
      const l = await cli(step, ["list"]);
      listItem(l, step);
      return l;
    };
    let cost = 0;
    const mk = await build(sb, "0.0.1");
    await cli("mkAdd", ["marketplace", "add", mk]);
    await cli("install", ["install", ID]);
    if (!has(await restart("installed"))) throw new Error("harness: enabled plugin not visible in init");
    await cli("disable", ["disable", ID]);
    const afterDisable = await list("afterDisable");
    const initDisabled = await restart("disabled");
    await build(sb, "0.0.2");
    await cli("mkUpdate", ["marketplace", "update", "lo-mk"]);
    await cli("update", ["update", ID]);
    const afterUpdate = await list("afterUpdate");
    const initUpdated = await restart("updated");
    let manualDisableWorks: boolean | null = null;
    if (item(afterUpdate)?.enabled === true) {
      await cli("manualDisable", ["disable", ID]);
      manualDisableWorks = listItem(await cli("manualList", ["list"]), "manualList").enabled === false;
    }
    // D-14: the account-synced arm cannot run here; check that a settings.json override survives enable/disable.
    const sf = join(sb.cfg, "settings.json");
    const cur = obj((await readJsonWithBak<Rec>(sf))?.value);
    await writeJsonAtomic(sf, { ...cur, enabledPlugins: { ...obj(cur.enabledPlugins), "ghost@synced": false } });
    await cli("enable", ["enable", ID]);
    await cli("disable2", ["disable", ID]);
    await list("finalList");
    await restart("final");
    const ghost = obj(obj((await readJsonWithBak<Rec>(sf))?.value).enabledPlugins)["ghost@synced"];
    const out = judge({ afterDisable, afterUpdate, initDisabled, initUpdated, ghost, manualDisableWorks });
    out.numbers.costUsd = cost;
    return out;
  },
  summarize(outcomes) {
    const n = (o: RunOutcome) => o.numbers as { verdicts: Record<string, Verdict> };
    return { numbers: { verdicts: aggregateByKey(outcomes.map((o) => n(o).verdicts)), accountSync: "unreachable", overall: aggregate(outcomes.map((o) => o.verdict)) } };
  },
};
