import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { realOs } from "../../src/platform/paths";
import { selectBackend, type SecretsDeps, secretsDeps } from "../../src/platform/secrets";
import { installShim, isPrivateKeyring } from "./fixtures/secret-tool-shim";

// Live: only inside test/integration/fixtures/keyring-session.ts (private bus + throwaway keyring, D-08).
const live = process.platform === "linux" && isPrivateKeyring() && secretsDeps.hasTool("secret-tool", realOs());
const nonce = randomBytes(4).toString("hex");
const V = 'zä\nl2="q"=x';
const used = new Set<string>();
const dirs: string[] = [];
const depsWith = (env: Record<string, string | undefined> = process.env): SecretsDeps => ({ ...secretsDeps, platform: "linux", os: { ...realOs(), env }, service: `loadout-spike-${nonce}` });

afterEach(async () => {
  const b = selectBackend(depsWith());
  for (const k of used) await b.delete(k).catch(() => {});
  used.clear();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe.skipIf(!live)("libsecret live", () => {
  test("round-trip", async () => {
    const b = selectBackend(depsWith());
    expect(b.name).toBe("libsecret");
    used.add("RT_KEY");
    expect(await b.get("RT_KEY")).toBeUndefined();
    await b.set("RT_KEY", V);
    expect(await b.get("RT_KEY")).toBe(V);
    await b.set("RT_KEY", "second");
    expect(await b.get("RT_KEY")).toBe("second");
    await b.set("RT_KEY", "");
    expect(await b.get("RT_KEY")).toBe("");
    await b.delete("RT_KEY");
    expect(await b.get("RT_KEY")).toBeUndefined();
    await b.delete("RT_KEY");
  });

  test("shim: value never in argv, env or cmdline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "secret-shim-"));
    dirs.push(dir);
    const { binDir, log } = await installShim(dir);
    const b = selectBackend(depsWith({ ...process.env, PATH: binDir + delimiter + (process.env.PATH ?? "") }));
    used.add("SHIM_KEY");
    await b.set("SHIM_KEY", V);
    expect(await b.get("SHIM_KEY")).toBe(V);
    await b.delete("SHIM_KEY");
    const lines = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; env: Record<string, string>; procCmdline: string | null });
    expect(lines.length).toBeGreaterThanOrEqual(3);
    const needles = [V, ...V.split("\n")];
    for (const l of lines) {
      const hay = [l.argv.join("\0"), Object.values(l.env).join("\0"), l.procCmdline ?? ""];
      for (const h of hay) for (const n of needles) expect(h.includes(n)).toBe(false);
    }
    expect(lines.some((l) => l.procCmdline !== null)).toBe(true);
  });
});
