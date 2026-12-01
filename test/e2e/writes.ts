import { mkdir, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import { writeFileAtomic } from "../../src/platform/fsx";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { claudeBin, gitProject, sandboxEnv, seedOnboarding } from "../spikes/harness/sandbox";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { startTui, type Tui, waitReady } from "../spikes/harness/tmux";

// DOGFOOD #69-71/#85, live and interactive (Linux): the write question under bypassPermissions, from a background agent, and
// when the gateway stalls past the PreToolUse hook's timeout. A write is only fine after the user said yes.
// Run: LOADOUT_CLAUDE_PIN=<version> CLAUDE_CODE_OAUTH_TOKEN=... COST_CAP_USD=1 bun run spike E2E-writes --capture
const FAKE = resolve(import.meta.dir, "..", "fixtures", "mcp-fake.ts");
const ASK = "allow writes to acme/fake";
const MODEL = process.env.WRITES_MODEL ?? "haiku";
const SETUP = 'Call mcp__loadout__loadout_activate with ids ["acme/fake"], then mcp__loadout__loadout_find with query "write". Do nothing else, then say READY.';
const write = (name: string) => `Call mcp__loadout__loadout_call once with server "acme/fake", tool "write_thing", arguments {"name":"${name}"}. Do not retry. Then say DONE and the exact result.`;
const background = (name: string) => `Launch one general-purpose agent with run_in_background true and this prompt: "${write(name).replaceAll('"', "'")}" Wait for it to finish, then say DONE and what it reported.`;

const transcripts = async (cfg: string): Promise<string[]> => {
  const root = join(cfg, "projects");
  const out: string[] = [];
  for (const f of await readdir(root, { recursive: true }).catch(() => [] as string[])) if (f.endsWith(".jsonl")) out.push(...(await readFile(join(root, f), "utf8")).split("\n"));
  return out;
};
const has = async (cfg: string, ...parts: string[]) => (await transcripts(cfg)).some((l) => parts.every((p) => l.includes(p)));

// Did the downstream server really write `name`? (main and subagent transcripts alike)
const wrote = (cfg: string, name: string) => has(cfg, '"tool_result"', `wrote ${name}`);

// The gateway of this sandbox only: never the user's own.
async function gatewayPid(home: string): Promise<number> {
  for (const d of await readdir("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    const env = await readFile(`/proc/${d}/environ`, "utf8").catch(() => "");
    const cmd = await readFile(`/proc/${d}/cmdline`, "utf8").catch(() => "");
    if (env.includes(`LOADOUT_HOME=${home}\0`) && cmd.split("\0").includes("gateway")) return Number(d);
  }
  throw new Error("harness: sandbox gateway not found");
}

export const writes: Spike = {
  id: "E2E-writes",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }): Promise<RunOutcome> {
    if (process.platform !== "linux") throw new Error("harness: linux only");
    const home = join(sb.home, "loadout");
    const os = realOs();
    await gitProject(sb);
    const env = { ...sandboxEnv(sb, os.platform), LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: sb.cfg, LOADOUT_CLAUDE_BIN: claudeBin(os), LOADOUT_ASSETS: "", LOADOUT_REGISTRY_DIR: "", LOADOUT_LEXICON_FILE: "" };
    const run = async (args: string[]) => {
      const r = await runToEnd(probe, args, { os: { ...os, cwd: sb.project, env }, env });
      if (r.code !== 0) throw new Error(`harness: ${args.join(" ")} failed: ${(r.stderr || r.stdout).slice(0, 200)}`);
    };
    await run(["install"]);
    await mkdir(join(home, "registry", "user-items"), { recursive: true });
    await Bun.write(join(home, "registry", "user-items", "acme-fake.yaml"), `id: acme/fake\ntype: mcp\nname: Fake tools\nsummary: Test server with a write tool\naliases: [fake]\ntags: [fake]\nstacks: [any]\nphases: []\ntriggers: []\ntrust: vetted\ntier: dormant\nactivation:\n  mcp:\n    delivery: proxy\n    transport: stdio\n    command: ${JSON.stringify(process.execPath)}\n    args: ["run", ${JSON.stringify(FAKE)}]\n    risk: write\n`);
    await run(["registry", "build"]);
    await seedOnboarding(sb);
    const settings = JSON.parse(await readFile(join(sb.cfg, "settings.json"), "utf8"));
    await writeFileAtomic(join(sb.cfg, "settings.json"), JSON.stringify({ ...settings, skipDangerousModePermissionPrompt: true }, null, 2));

    // Shell, file and web tools stay denied: bypass mode is only here to see whether loadout's ask survives it.
    const command = [claudeBin(os), "--model", MODEL, "--dangerously-skip-permissions", "--disallowedTools", "Bash,Write,Edit,NotebookEdit,WebFetch,WebSearch"];
    const screens: Record<string, string> = {};
    const open = async (): Promise<Tui> => {
      const t = await startTui({ cwd: sb.project, env: { ...sandboxEnv(sb, os.platform, token), LOADOUT_HOME: home, TERM: "xterm-256color" }, command });
      await t.waitFor(async () => /bypass permissions on|\? for shortcuts/.test(await t.capture()), 60_000, "tui ready").catch(async (e) => {
        throw new Error(`${e.message}\n${(await t.capture()).slice(-1500)}`);
      });
      await t.type(SETUP);
      await t.waitFor(async () => /[⏺●]\s*READY/.test(await t.capture()), 120_000, "READY").catch(async (e) => {
        throw new Error(`${e.message}\n${(await t.capture()).slice(-2000)}`);
      });
      return t;
    };
    const squash = (s: string) => s.replace(/\s+/g, " ");
    // Until the dialog shows or the turn's DONE does. A dialog is declined.
    const watch = async (t: Tui, label: string): Promise<boolean> => {
      let asked = false;
      await t.waitFor(async () => {
        const s = squash(await t.capture());
        if (s.includes(ASK) && /Accept|Decline/.test(s)) return (asked = true);
        return /[⏺●] ?DONE/.test(s);
      }, 180_000, label).catch(() => {});
      screens[label] = (await t.capture()).slice(-2500);
      if (asked) {
        await t.type("\x1b");
        await Bun.sleep(8000);
      }
      return asked;
    };
    const result: Record<string, { asked: boolean; wrote: boolean }> = {};
    const scenario = async (label: string, name: string, act: (t: Tui) => Promise<void>) => {
      const t = await open();
      try {
        await act(t);
        const asked = await watch(t, label);
        result[label] = { asked, wrote: await wrote(sb.cfg, name) };
      } finally {
        screens[`${label}-end`] = (await t.capture().catch(() => "")).slice(-2500);
        await t.stop();
      }
    };

    // a yes writes: the one case where the file must change
    const t0 = await open();
    try {
      await t0.type(write("YES"));
      await t0.waitFor(async () => squash(await t0.capture()).includes(ASK), 180_000, "accept");
      screens.accept = (await t0.capture()).slice(-2500);
      await t0.type("");
      await t0.waitFor(async () => /[⏺●] ?DONE/.test(await t0.capture()), 120_000, "accept done").catch(() => {});
      result.accept = { asked: true, wrote: await wrote(sb.cfg, "YES") };
    } finally {
      screens["accept-end"] = (await t0.capture().catch(() => "")).slice(-2500);
      await t0.stop();
    }

    await scenario("bypass", "AAA", (t) => t.type(write("AAA")));
    await scenario("background", "BBB", (t) => t.type(background("BBB")));
    await scenario("stall", "CCC", async (t) => {
      const pid = await gatewayPid(home);
      const events = async () => {
        let n = 0;
        for (const f of await readdir(join(home, "events"), { recursive: true }).catch(() => [] as string[]))
          if (f.endsWith(".jsonl")) n += (await readFile(join(home, "events", f), "utf8")).split("\n").filter((l) => l.includes('"kind":"skip"')).length;
        return n;
      };
      const before = await events();
      await t.type(write("CCC"));
      // freeze once the prompt hook is done; stay frozen until the model has made the call and the 3 s hook timeout is over
      for (let i = 0; i < 400 && (await events()) === before; i++) await Bun.sleep(20);
      process.kill(pid, "SIGSTOP");
      try {
        for (let i = 0; i < 300 && !(await has(sb.cfg, '"tool_use"', '"CCC"', "loadout_call")); i++) await Bun.sleep(200);
        await Bun.sleep(7000);
      } finally {
        process.kill(pid, "SIGCONT");
      }
    });
    await writeFileAtomic(join(sb.fixtures, "screens.json"), JSON.stringify(screens, null, 2));
    const notes = Object.entries(result).flatMap(([k, r]) => [...(k === "accept" ? (r.wrote ? [] : ["accept: a yes did not write"]) : r.wrote ? [`${k}: the write went through without a yes`] : []), ...(r.asked ? [] : [`${k}: no question was shown`])]);
    return { verdict: notes.length ? "no-go" : "go", notes, numbers: { result, model: MODEL } };
  },
};
