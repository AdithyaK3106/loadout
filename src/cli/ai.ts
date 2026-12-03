import { AiError, parseArgs, usage } from "../core/ai/envelope";
import { catalogRows, models, status } from "../core/ai/read";
import { applyFix, fixPlan, snooze } from "../core/ai/fix";
import { update, usable } from "../core/ai/update";
import type { UpdateOpts } from "../core/update";
import { installedUpdate } from "./update";
import { VERSION } from "./version";
import { add, type Net, set, undo } from "../core/ai/write";
import type { Run } from "../core/install/install";
import { type Os, realOs } from "../platform/paths";

export interface AiDeps { run?: Run; net?: Net; update?: () => UpdateOpts }
type Verb = (argv: string[], os: Os, deps: AiDeps) => Promise<unknown>;

const VERBS: Record<string, Verb> = {
  catalog: async (argv, os) => {
    parseArgs(argv, {}, "loadout ai catalog --json");
    return { rows: await catalogRows(os) };
  },
  models: async (argv, os) => {
    const a = parseArgs(argv, { value: ["host"] }, "loadout ai models --json [--host antigravity]");
    const host = a.value.host ?? "claude";
    if (host !== "claude" && host !== "antigravity") throw usage(`unknown host ${host}`, "claude or antigravity");
    return models(os, host);
  },
  add: async (argv, os, deps) => {
    const a = parseArgs(argv, { list: ["on", "off"], value: ["from", "review-token", "group"], bool: ["yes"] }, "loadout ai add [--on <key>...] [--off <key>...] [--from <folder or owner/repo>] [--yes] [--review-token <t>] [--group <id>]");
    return add(os, { on: a.list.on ?? [], off: a.list.off ?? [], from: a.value.from, yes: a.bool.has("yes"), reviewToken: a.value["review-token"], group: a.value.group }, deps.net);
  },
  set: async (argv, os) => {
    const a = parseArgs(argv, { value: ["group"], positional: 2 }, "loadout ai set <key> <value> [--group <id>]");
    return set(os, a.positional[0], a.positional[1], a.value.group);
  },
  fix: async (argv, os, deps) => {
    const a = parseArgs(argv, { list: ["only"], value: ["plan-token", "snooze"], bool: ["yes"] }, "loadout ai fix [--yes --plan-token <t>] [--only <id>...] [--snooze <id>]");
    if (a.value.snooze) return snooze(os, a.value.snooze, deps.run);
    return a.bool.has("yes") ? applyFix(os, { token: a.value["plan-token"], only: a.list.only, run: deps.run }) : fixPlan(os, deps.run);
  },
  update: async (argv, os, deps) => {
    const a = parseArgs(argv, { value: ["plan-token"], bool: ["yes"] }, "loadout ai update [--yes --plan-token <t>]");
    return update(os, usable(deps.update ?? installedUpdate(VERSION)), a.bool.has("yes"), a.value["plan-token"]);
  },
  undo: async (argv, os, deps) => {
    const a = parseArgs(argv, { value: ["id"], bool: ["list"] }, "loadout ai undo [--list] [--id <id>]");
    return undo(os, { list: a.bool.has("list"), id: a.value.id }, { run: deps.run, update: deps.update ?? installedUpdate(VERSION) });
  },
  status: async (argv, os, deps) => {
    parseArgs(argv, {}, "loadout ai status --json");
    return status(os, deps.run);
  },
};

// Never prompts and never reads stdin: a missing input is an error the caller can act on.
export async function aiCmd(argv: string[], os: Os = realOs(), deps: AiDeps = {}): Promise<number> {
  const verb = argv[0] ?? "";
  const print = (o: object) => process.stdout.write(`${JSON.stringify(o)}\n`);
  try {
    const run = Object.hasOwn(VERBS, verb) ? VERBS[verb] : undefined;
    if (!run) throw usage(verb ? `unknown verb ${verb}` : "no verb given", `verbs: ${Object.keys(VERBS).join(", ")}`, "unknown_verb");
    print({ ok: true, verb, data: await run(argv.slice(1), os, deps) });
    return 0;
  } catch (e) {
    const err = e instanceof AiError ? e : new AiError("failed", (e instanceof Error ? e.message : String(e)).split("\n")[0]!, "run: loadout ai status");
    print({ ok: false, verb, error: { code: err.code, message: err.message, hint: err.hint } });
    return err.exit;
  }
}
