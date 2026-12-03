import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { releaseBuild } from "./release-build";
import { hostTarget } from "./build";

// PRD v1.0 "clean-machine install": the real binary, the real install script and a real Claude Code, in a throwaway home.
// install -> library sync -> registry build -> doctor -> uninstall, and nothing of loadout's may be left in the Claude config.
// Needs LOADOUT_CLAUDE_BIN (a Claude Code binary; no login) and network access for `library sync`.
const claude = process.env.LOADOUT_CLAUDE_BIN;
if (!claude || !existsSync(claude)) throw new Error("set LOADOUT_CLAUDE_BIN to a Claude Code binary");
const root = await mkdtemp(join(tmpdir(), "clean-install-"));
const win = process.platform === "win32";
const dir = (n: string) => join(root, n);
for (const d of ["home", "cfg", "bin", "release", "tmp", "project"]) await mkdir(dir(d), { recursive: true });
await releaseBuild({ version: "v0.0.0-ci", outdir: dir("release"), targets: [hostTarget()], publicKey: "" });

const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const f = Bun.file(join(dir("release"), basename(new URL(req.url).pathname)));
    return (await f.exists()) ? new Response(f) : new Response("no", { status: 404 });
  },
});

// Everything that could point at the real user is replaced.
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  HOME: dir("home"), USERPROFILE: dir("home"), APPDATA: join(dir("home"), "roaming"), LOCALAPPDATA: join(dir("home"), "local"),
  XDG_DATA_HOME: join(dir("home"), "data"), XDG_CONFIG_HOME: join(dir("home"), "config"),
  CLAUDE_CONFIG_DIR: dir("cfg"), LOADOUT_HOME: join(dir("home"), "loadout"), LOADOUT_INSTALL_DIR: dir("bin"),
  LOADOUT_BASE_URL: `http://127.0.0.1:${server.port}`, DISABLE_AUTOUPDATER: "1",
};
delete env.CLAUDE_CODE_OAUTH_TOKEN;

async function run(cmd: string[]): Promise<string> {
  console.log(`> ${cmd.map((c) => basename(c)).join(" ")}`);
  // Asynchronous: the release server above must keep answering while the installer downloads from it.
  const p = Bun.spawn(cmd, { env, cwd: dir("project"), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  console.log(out + err);
  if (code !== 0) throw new Error(`${cmd.join(" ")} exited ${code}`);
  return out;
}

try {
  const scripts = import.meta.dir;
  await run(win ? ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(scripts, "install.ps1"), "-NoModifyPath"] : ["sh", join(scripts, "install.sh"), "--no-modify-path"]);
  const bin = join(dir("bin"), win ? "loadout.exe" : "loadout");
  if (!(await run([bin, "version"])).includes("v0.0.0-ci")) throw new Error("wrong version installed");
  await run([bin, "library", "sync"]);
  await run([bin, "registry", "build"]);
  await run([bin, "doctor"]); // exits 1 on any FAIL
  delete env.CLAUDECODE; // a human is uninstalling here, also when this runs from inside an agent
  delete env.AI_AGENT;
  await run([bin, "uninstall", "--keep-data", "--yes"]);
  await run([bin, "doctor", "--uninstalled"]);
  const settings = await readFile(join(dir("cfg"), "settings.json"), "utf8").catch(() => "");
  const registered = await readFile(join(dir("cfg"), ".claude.json"), "utf8").catch(() => "{}");
  if (/_hook_|loadout/i.test(settings)) throw new Error(`uninstall left settings behind: ${settings.slice(0, 400)}`);
  if (JSON.parse(registered).mcpServers?.loadout) throw new Error("uninstall left the MCP server registered");
  for (const left of ["agents/loadout-scout.md", "skills/load/SKILL.md"]) if (existsSync(join(dir("cfg"), left))) throw new Error(`uninstall left ${left}`);
  console.log(`clean install ok (${hostTarget()})`);
} finally {
  server.stop(true);
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
process.exit(0);
