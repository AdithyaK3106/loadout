import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LOADOUT_ENTRY, compile } from "../../scripts/build";

// PRD §7 requirements that need the compiled binary. Timings are medians of several starts: one slow start on a shared
// runner is noise, a slow median is a regression. Windows process start is slower, so it gets twice the time budget.
const slack = process.platform === "win32" ? 2 : 1;
let tmp: string;
let bin: string;

beforeAll(async () => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "loadout-nfr-")));
  bin = join(tmp, "loadout" + (process.platform === "win32" ? ".exe" : ""));
  await compile(LOADOUT_ENTRY, bin);
  Bun.spawnSync([bin, "version"]); // the first start pays for the file cache (and Windows antivirus), not for loadout
}, 90_000);
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

function sandbox() {
  const d = fs.mkdtempSync(join(tmp, "s-"));
  const home = join(d, "home");
  const claude = join(d, "claude");
  fs.cpSync("registry", join(home, "registry"), { recursive: true });
  fs.writeFileSync(join(home, "config.json"), JSON.stringify({ hook_token: "f".repeat(32) }));
  fs.writeFileSync(join(home, "config.yaml"), "routing:\n  default: auto\n");
  return { home, claude };
}
const envOf = (s: { home: string; claude: string }) => ({ ...(process.env as Record<string, string>), LOADOUT_HOME: s.home, CLAUDE_CONFIG_DIR: s.claude });

async function connect(s: { home: string; claude: string }) {
  const client = new Client({ name: "t", version: "0" });
  await client.connect(new StdioClientTransport({ command: bin, args: ["gateway"], stderr: "pipe", env: envOf(s) }));
  return client;
}
const median = (ms: number[]) => ms.sort((a, b) => a - b)[Math.floor(ms.length / 2)]!;

test("NFR-10: the binary is at most 130 MB", () => {
  expect(fs.statSync(bin).size).toBeLessThanOrEqual(130 * 1024 * 1024);
});

test("NFR-3: the gateway answers within 300 ms of starting", async () => {
  const s = sandbox();
  const ms: number[] = [];
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now();
    const c = await connect(s);
    ms.push(performance.now() - t0);
    await c.close();
  }
  expect(median(ms)).toBeLessThanOrEqual(300 * slack);
}, 60_000);

test("NFR-4: the status line takes at most 50 ms and a command hook at most 80 ms, startup included", () => {
  const s = sandbox();
  const time = (args: string[]) => {
    const ms: number[] = [];
    for (let i = 0; i < 11; i++) {
      const t0 = performance.now();
      const r = Bun.spawnSync([bin, ...args], { env: envOf(s), stdin: Buffer.from(JSON.stringify({ session_id: "sess-NFR00001", cwd: tmp })) });
      ms.push(performance.now() - t0);
      expect(r.exitCode).toBe(0);
    }
    return median(ms);
  };
  expect(time(["statusline"])).toBeLessThanOrEqual(50 * slack);
  expect(time(["hook", "session-start"])).toBeLessThanOrEqual(80 * slack);
}, 60_000);

test("NFR-8: ten sessions at once keep their own state", async () => {
  const s = sandbox();
  const clients = await Promise.all(Array.from({ length: 10 }, () => connect(s)));
  const sid = (i: number) => `sess-MANY${String(i).padStart(4, "0")}`;
  for (let round = 0; round < 3; round++)
    await Promise.all(clients.map((c, i) => c.callTool({ name: "_hook_prompt", arguments: { hook_token: "f".repeat(32), session_id: sid(i), prompt: `Refactor module ${i} round ${round} and add pytest coverage for it`, cwd: tmp } })));
  for (let i = 0; i < 10; i++) {
    const state = JSON.parse(fs.readFileSync(join(s.home, "state", "sessions", `${sid(i)}.json`), "utf8"));
    expect([state.session_id, state.turn]).toEqual([sid(i), 3]);
  }
  await Promise.all(clients.map((c) => c.close()));
}, 90_000);
