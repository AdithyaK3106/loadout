import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { createToken, takeToken } from "../core/ai/tokens";
import { writeFileAtomic } from "../platform/fsx";
import type { Check } from "../core/install/doctor";
import { hookEvents } from "../core/install/hooks";
import { claudeRunner, readManifest, readSettings, type Run, uninstall, within } from "../core/install/install";
import { libraryDir } from "../core/activators/skills";
import { userItemsDir } from "../core/registry/load";
import { PHASE_AGENT_KINDS, phaseAgentName } from "../core/runs/policies";
import { type Os, realOs, resolvePaths } from "../platform/paths";

// SIMPLIFY §12: a human command. Data is always asked about, it plans before it acts, and there is no undo.
export interface UninstallDeps { run?: Run; tty?: boolean; ask?: (question: string) => Promise<string>; say?: (line: string) => void; exe?: string }

const USAGE = "usage: loadout uninstall (--keep-data | --purge) [--yes] [--own export|delete|keep] [--export-to <folder>] [--plan-token <token>]";
const OWN = ["export", "delete", "keep"] as const;

async function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

// The user's own add-ons: their registry entries and the library content under the same key.
async function ownAddons(home: string): Promise<string[]> {
  return (await readdir(userItemsDir(home)).catch(() => [] as string[])).filter((f) => f.endsWith(".yaml")).map((f) => f.slice(0, -5)).sort();
}

async function exportOwn(home: string, keys: string[], to: string): Promise<void> {
  await mkdir(join(to, "registry", "user-items"), { recursive: true });
  await mkdir(join(to, "library"), { recursive: true });
  for (const key of keys) {
    await cp(join(userItemsDir(home), `${key}.yaml`), join(to, "registry", "user-items", `${key}.yaml`));
    const content = join(home, "library", key);
    if (existsSync(content)) await cp(content, join(to, "library", key), { recursive: true, dereference: true });
  }
}

// Only the two lines the installer wrote for the folder this binary is in; a PATH line for anything else is not ours to judge.
async function removePathLines(os: Os, exe: string, say: (l: string) => void): Promise<void> {
  const line = `export PATH="${dirname(exe)}:$PATH"`;
  for (const rc of [".profile", ".zshrc", ".bashrc"].map((f) => join(os.homedir, f))) {
    const text = await readFile(rc, "utf8").catch(() => undefined);
    const block = `\n# added by the loadout installer\n${line}\n`;
    if (!text?.includes(block)) continue;
    await writeFileAtomic(rc, text.split(block).join("")); // writes through a link, never leaves half a profile
    say(`removed the PATH line from ${rc}`);
  }
}

export async function uninstalledChecks(os: Os = realOs(), run: Run = claudeRunner(os)): Promise<Check[]> {
  const { home, claude } = resolvePaths(os);
  const check = (name: string, there: boolean, detail: string): Check => ({ name, status: there ? "fail" : "ok", detail: there ? detail : "removed" });
  const settings = (await readSettings(claude).catch(() => undefined)) as Record<string, unknown> | undefined;
  const mcp = await run(["mcp", "get", "loadout"]).catch(() => undefined);
  const agents = ["loadout-scout", ...PHASE_AGENT_KINDS.map(phaseAgentName)].filter((n) => existsSync(join(claude, "agents", `${n}.md`)));
  const skills = (await readdir(join(claude, "skills")).catch(() => [] as string[])).filter((n) => n.startsWith("loadout-") || n.startsWith("lo-"));
  return [
    check("install manifest", !!(await readManifest(home)), `still in ${home}`),
    check("hooks", !!settings && hookEvents(settings).length > 0, "settings.json still has loadout hooks"),
    check("status line", /loadout/.test(String((settings?.statusLine as { command?: unknown } | undefined)?.command ?? "")), "settings.json still runs loadout's status line"),
    check("mcp server", mcp?.code === 0, "still registered with Claude Code"),
    check("agents", agents.length > 0, `still there: ${agents.join(", ")}`),
    check("skills", skills.length > 0, `still there: ${skills.join(", ")}`),
  ];
}

export async function uninstallCmd(args: string[], os: Os = realOs(), deps: UninstallDeps = {}): Promise<number> {
  const say = deps.say ?? ((l: string) => void process.stdout.write(`${l}\n`));
  const tty = deps.tty ?? !!(process.stdin.isTTY && process.stdout.isTTY);
  const ask = deps.ask ?? prompt;
  const ai = !!(os.env.CLAUDECODE || os.env.AI_AGENT);
  const stop = (why: string) => (say(`${why} Nothing was changed.`), 2);

  const flags = new Set<string>();
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (["--keep-data", "--purge", "--yes"].includes(a)) flags.add(a);
    else if (["--own", "--export-to", "--plan-token"].includes(a) && args[i + 1] !== undefined) values[a] = args[++i]!;
    else return stop(`unknown option: ${a}. ${USAGE}.`);
  }
  if (flags.has("--keep-data") && flags.has("--purge")) return stop("--keep-data and --purge cannot go together.");

  const { home, claude } = resolvePaths(os);
  const m = await readManifest(home);
  if (!m) return say("nothing to uninstall: no install manifest found"), 0;

  let data = flags.has("--purge") ? "purge" : flags.has("--keep-data") ? "keep" : undefined;
  if (!data && tty && !ai) data = { keep: "keep", purge: "purge" }[(await ask("Keep your loadout data (spend ledger, undo history, library, your own add-ons) or delete it? Type keep or purge: ")).trim()];
  if (!data) return stop("Say what happens to your data: --keep-data or --purge (there is no default).");

  const own = data === "purge" ? await ownAddons(home) : [];
  let choice = values["--own"] ?? (values["--export-to"] ? "export" : undefined);
  if (choice && !(OWN as readonly string[]).includes(choice)) return stop(`--own is one of ${OWN.join(", ")}.`);
  const to = resolve(os.cwd, values["--export-to"] ?? join(os.homedir, "loadout-own-addons"));

  say("Will remove from Claude Code: hooks, MCP registration, agents, bundled skills, status line (your previous one comes back), permissions, the installer's PATH line; plugins loadout switched off are switched back on. Files you edited are kept and listed.");
  say(data === "keep" ? `Will keep: ${home} (spend ledger, snoozes, undo history, library, your own add-ons).` : `Will remove: ${home} (spend ledger, snoozes, undo history, library cache${own.length ? "" : ", settings"}).`);
  if (own.length) say(`Your own add-ons (${own.length}): ${own.join(", ")}. Will keep or remove them as you answer.`);

  if (own.length && !choice) {
    if (tty && !ai) choice = (await ask(`Your own add-ons: export them to ${to} and delete, delete without a copy, or keep them? Type export, delete or keep: `)).trim();
    if (!choice || !(OWN as readonly string[]).includes(choice)) return stop("Your own add-ons need a separate answer: --own export, --own delete or --own keep.");
  }
  if (own.length && choice === "export") {
    if (within(home, to)) return stop(`${to} is inside the data folder that is about to be deleted.`);
    if ((await readdir(to).catch(() => [])).length) return stop(`${to} already has files in it; pick an empty folder with --export-to.`);
  }

  const plan = { data, own, choice: own.length ? choice : null, to: own.length && choice === "export" ? to : null };
  if (ai) {
    const again = ["loadout uninstall", `--${data === "keep" ? "keep-data" : "purge"}`, ...(own.length ? ["--own", choice!] : []), ...(values["--export-to"] ? ["--export-to", JSON.stringify(to)] : [])].join(" ");
    if (!flags.has("--yes")) return say(`Show this plan to the user. Only after they say yes, run: ${again} --yes --plan-token ${await createToken(home, "uninstall", plan)}`), 0;
    const token = values["--plan-token"];
    if (!token || (await takeToken(home, "uninstall", token, plan)) !== "ok") return stop("Under an AI, --yes needs the plan token of this exact plan: run the command without --yes first.");
  } else if (!flags.has("--yes")) {
    if (!tty) return stop("There is no terminal to confirm in; add --yes.");
    if (!/^y(es)?$/i.test((await ask("Uninstall now? There is no undo. [y/N] ")).trim())) return stop("Not confirmed.");
  }

  try {
    if (own.length && choice === "export") {
      await exportOwn(home, own, to);
      say(`exported your own add-ons to ${to}`);
    }
    await uninstall({ os, removeData: data === "purge", ...(own.length && choice === "keep" ? { keepOwn: own } : {}), ...(deps.run ? { run: deps.run } : {}), log: say });
    await removePathLines(os, deps.exe ?? process.execPath, say);
    if (os.platform === "win32") say("If the installer added loadout to your PATH, remove it in your Windows environment settings.");
  } catch (e) {
    say(e instanceof Error ? e.message : String(e));
    return 1;
  }
  say("Check with: loadout doctor --uninstalled");
  return 0;
}
