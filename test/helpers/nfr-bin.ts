import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LOADOUT_ENTRY, compile } from "../../scripts/build";

// Shared by test/integration/nfr.test.ts and test/perf/nfr-perf.test.ts: a compiled binary in a tmp dir plus sandboxed homes.
export type Sandbox = { home: string; claude: string };
export type NfrBin = { tmp: string; bin: string; sandbox: () => Sandbox; envOf: (s: Sandbox) => Record<string, string>; connect: (s: Sandbox) => Promise<Client>; cleanup: () => void };

export async function buildNfrBin(): Promise<NfrBin> {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "loadout-nfr-")));
  const bin = join(tmp, "loadout" + (process.platform === "win32" ? ".exe" : ""));
  await compile(LOADOUT_ENTRY, bin);
  Bun.spawnSync([bin, "version"]); // the first start pays for the file cache (and Windows antivirus), not for loadout
  const sandbox = (): Sandbox => {
    const d = fs.mkdtempSync(join(tmp, "s-"));
    const home = join(d, "home");
    fs.cpSync(resolve(import.meta.dir, "../../registry"), join(home, "registry"), { recursive: true });
    fs.writeFileSync(join(home, "config.json"), JSON.stringify({ hook_token: "f".repeat(32) }));
    fs.writeFileSync(join(home, "config.yaml"), "routing:\n  default: auto\n");
    return { home, claude: join(d, "claude") };
  };
  const envOf = (s: Sandbox) => ({ ...(process.env as Record<string, string>), LOADOUT_HOME: s.home, CLAUDE_CONFIG_DIR: s.claude });
  const connect = async (s: Sandbox) => {
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StdioClientTransport({ command: bin, args: ["gateway"], stderr: "pipe", env: envOf(s) }));
    return client;
  };
  return { tmp, bin, sandbox, envOf, connect, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) };
}
