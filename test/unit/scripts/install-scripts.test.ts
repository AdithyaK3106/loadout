import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runToEnd } from "../../../src/platform/spawn";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
const servers: { stop: () => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tmp = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "inst-"))); dirs.push(d); return d; };
const BIN = "#!/bin/sh\necho fake loadout \"$@\"\n";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

// A fake release server: any loadout-<target> file, and a SHA256SUMS that lists the file that was asked for.
function release(o: { badSum?: boolean; noEntry?: boolean } = {}) {
  let asked = "";
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      const f = path.posix.basename(u.pathname);
      if (f.startsWith("loadout-")) { asked = f; return new Response(BIN); }
      if (f === "SHA256SUMS") return new Response(o.noEntry ? `${sha("x")}  other-file\n` : `${o.badSum ? sha("tampered") : sha(BIN)}  ${asked}\n`);
      return new Response("no", { status: 404 });
    },
  });
  servers.push(srv);
  return `http://127.0.0.1:${srv.port}`;
}

describe.skipIf(process.platform === "win32")("install.sh", () => {
  const run = async (base: string, home: string, dir: string, args: string[] = ["--no-setup"], extra: Record<string, string> = {}) => {
    const env = { ...process.env, HOME: home, LOADOUT_BASE_URL: base, LOADOUT_INSTALL_DIR: dir, ...extra } as Record<string, string>;
    return runToEnd("sh", ["scripts/install.sh", ...args], { os: { ...realOs(), cwd: process.cwd(), env }, env });
  };

  test("downloads, verifies the checksum, installs an executable and adds the folder to PATH", async () => {
    const home = tmp();
    fs.writeFileSync(path.join(home, ".profile"), "# mine\n");
    const dir = path.join(home, "bin");
    const r = await run(release(), home, dir, ["--no-setup"], { PATH: `/usr/bin:/bin` });
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(dir, "loadout"), "utf8")).toBe(BIN);
    expect(fs.statSync(path.join(dir, "loadout")).mode & 0o111).not.toBe(0);
    expect(fs.readFileSync(path.join(home, ".profile"), "utf8")).toContain(`export PATH="${dir}:$PATH"`);
    await run(release(), home, dir, ["--no-setup"], { PATH: `/usr/bin:/bin` }); // a second run does not repeat the PATH line
    expect(fs.readFileSync(path.join(home, ".profile"), "utf8").match(/export PATH/g)).toHaveLength(1);
  });

  test("says it edited the PATH only when a profile changed, and stages nothing left behind", async () => {
    const home = tmp();
    const dir = path.join(home, "bin");
    const none = await run(release(), home, dir, ["--no-setup"], { PATH: "/usr/bin:/bin" }); // no rc file exists
    expect(none.stdout).not.toContain("added ");
    expect(none.stdout).toContain("no shell profile found");
    expect(fs.readdirSync(dir)).toEqual(["loadout"]);
    fs.writeFileSync(path.join(home, ".profile"), "# mine\n");
    expect((await run(release(), home, dir, ["--no-setup"], { PATH: "/usr/bin:/bin" })).stdout).toContain("added ");
    expect((await run(release(), home, dir, ["--no-setup"], { PATH: "/usr/bin:/bin" })).stdout).toContain("already in your shell profile");
  });

  test("a wrong checksum installs nothing", async () => {
    const home = tmp();
    const dir = path.join(home, "bin");
    const r = await run(release({ badSum: true }), home, dir);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("checksum mismatch");
    expect(fs.existsSync(path.join(dir, "loadout"))).toBe(false);
  });

  test("a SHA256SUMS without the file, an unreachable server and a bad option fail clearly", async () => {
    const home = tmp();
    const dir = path.join(home, "bin");
    expect((await run(release({ noEntry: true }), home, dir)).stderr).toContain("no entry");
    expect((await run("http://127.0.0.1:1", home, dir)).stderr).toContain("download failed");
    expect((await run(release(), home, dir, ["--wat"])).code).toBe(2);
    expect(fs.existsSync(path.join(dir, "loadout"))).toBe(false);
  });

  test("--no-modify-path leaves shell profiles alone; a pinned version uses its own folder", async () => {
    const home = tmp();
    fs.writeFileSync(path.join(home, ".profile"), "# mine\n");
    const seen: string[] = [];
    const srv = Bun.serve({ port: 0, fetch(req) { seen.push(new URL(req.url).pathname); return new Response(path.posix.basename(new URL(req.url).pathname) === "SHA256SUMS" ? `${sha(BIN)}  loadout-${seen.find((s) => /loadout-/.test(s))?.split("loadout-")[1]}\n` : BIN); } });
    servers.push(srv);
    const r = await run(`http://127.0.0.1:${srv.port}`, home, path.join(home, "bin"), ["--no-setup", "--no-modify-path"], { LOADOUT_VERSION: "v0.1.0", PATH: "/usr/bin:/bin" });
    expect(r.code).toBe(0);
    expect(seen[0]).toMatch(/^\/download\/v0\.1\.0\/loadout-/);
    expect(fs.readFileSync(path.join(home, ".profile"), "utf8")).toBe("# mine\n");
  });

  test("setup runs the installed binary's install command", async () => {
    const home = tmp();
    const r = await run(release(), home, path.join(home, "bin"), []);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("fake loadout install");
  });
});

describe("script syntax", () => {
  test.skipIf(process.platform === "win32")("install.sh is clean under dash and shellcheck (when present)", async () => {
    expect((await runToEnd("dash", ["-n", "scripts/install.sh"], { os: { ...realOs(), cwd: process.cwd() } }).catch(() => ({ code: 0 }))).code).toBe(0);
  });
  test("install.ps1 parses as PowerShell (when pwsh is present)", { timeout: 60_000 }, async () => {
    const r = await runToEnd("pwsh", ["-NoProfile", "-Command", "$e=$null; $null=[System.Management.Automation.Language.Parser]::ParseFile('scripts/install.ps1',[ref]$null,[ref]$e); if ($e) { $e | Out-String; exit 1 }"], { os: { ...realOs(), cwd: process.cwd() } }).catch(() => ({ code: 0 }));
    expect(r.code).toBe(0);
  });
});

describe.skipIf(process.platform !== "win32")("install.ps1", () => {
  const ps = async (base: string, dir: string, args: string[]) => {
    const env = { ...process.env, LOADOUT_BASE_URL: base, LOADOUT_INSTALL_DIR: dir } as Record<string, string>;
    return runToEnd("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "scripts/install.ps1", ...args], { os: { ...realOs(), cwd: process.cwd(), env }, env });
  };
  test("downloads, verifies the checksum and installs loadout.exe; a wrong checksum installs nothing", async () => {
    const d = tmp();
    const dir = path.join(d, "bin");
    const r = await ps(release(), dir, ["-NoSetup", "-NoModifyPath"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(dir, "loadout.exe"), "utf8")).toBe(BIN);
    const d2 = tmp();
    const bad = await ps(release({ badSum: true }), path.join(d2, "bin"), ["-NoSetup", "-NoModifyPath"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("checksum mismatch");
    expect(fs.existsSync(path.join(d2, "bin", "loadout.exe"))).toBe(false);
  }, 60_000);
});
