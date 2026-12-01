import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CLAUDE_CODE_VERSION = "2.1.323";
export const SHA256: Record<string, string> = {
  "darwin-arm64": "5432918d904a9b6afef7bb79d20df24d76052eabc1f41bceb84091d21f8889a7",
  "win32-x64": "5064e6e0572dca86257363ca04d48653eef20ef27f1bd04b504ed7199ed3fd13",
  "linux-x64": "604d29a6869409106b6a1110bdadcc8b72e8654a5a865d23258f938a696e348e",
};

export function pinnedKey(platform: string = process.platform, arch: string = process.arch): string {
  const k = `${platform}-${arch}`;
  if (k in SHA256) return k;
  throw new Error(`no pinned Claude Code build for ${k}`);
}

export const binaryName = (key: string): string => (key.startsWith("win32-") ? "claude.exe" : "claude");

export function verifySha(buf: Uint8Array, key: string, table: Record<string, string> = SHA256): void {
  const got = new Bun.CryptoHasher("sha256").update(buf).digest("hex");
  if (got !== table[key]) throw new Error(`sha256 mismatch for ${key}`);
}

if (import.meta.main) {
  try {
    const key = pinnedKey();
    const bin = binaryName(key);
    const res = await fetch(`https://downloads.claude.ai/claude-code-releases/${CLAUDE_CODE_VERSION}/${key}/${bin}`, { signal: AbortSignal.timeout(120_000) });
    if (res.status !== 200) throw new Error(`download failed: HTTP ${res.status}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    verifySha(buf, key);
    // Fresh private folder: a fixed name could be a pre-planted symlink.
    const dir = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), `claude-${CLAUDE_CODE_VERSION}-`));
    const out = join(dir, bin);
    await writeFile(out, buf);
    if (process.platform !== "win32") await chmod(out, 0o755);
    console.log(`LOADOUT_CLAUDE_BIN=${out}`);
  } catch (e) {
    console.error(`install-claude: ${(e as Error).message}`);
    process.exit(1);
  }
}
