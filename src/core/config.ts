import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { withLock } from "../platform/locks";
import { fsxDeps, readJsonWithBak, writeFileAtomic } from "../platform/fsx";

async function writeToken(home: string, hook_token: string): Promise<void> {
  const file = join(home, "config.json");
  const cur = (await readJsonWithBak<Record<string, unknown>>(file))?.value ?? {};
  await mkdir(home, { recursive: true });
  // Keep other keys; 0600 because the token authenticates hook callers.
  await writeFileAtomic(file, `${JSON.stringify({ ...cur, hook_token }, null, 2)}\n`, fsxDeps, 0o600);
}

export const newHookToken = () => randomBytes(16).toString("hex");

// A reinstall gets a new token: hooks written by the old install stop working, which is the point.
export async function rotateHookToken(home: string, token = newHookToken()): Promise<string> {
  await mkdir(home, { recursive: true });
  await withLock(join(home, "config.json"), "config", () => writeToken(home, token));
  return token;
}

// Read-only: the stored token, or undefined. (loadConfig creates one; doctor must not.)
export async function readHookToken(home: string): Promise<string | undefined> {
  const v = (await readJsonWithBak<Record<string, unknown>>(join(home, "config.json")).catch(() => undefined))?.value?.hook_token;
  return typeof v === "string" && v ? v : undefined;
}

export async function loadConfig(home: string): Promise<{ hook_token: string }> {
  const file = join(home, "config.json");
  const read = async () => (await readJsonWithBak<Record<string, unknown>>(file))?.value ?? {};
  const has = (cur: Record<string, unknown>) => (typeof cur.hook_token === "string" && cur.hook_token ? cur.hook_token : undefined);
  const fast = has(await read());
  if (fast) return { hook_token: fast };
  await mkdir(home, { recursive: true });
  // Two gateways starting together: the second re-reads under the lock and keeps the first one's token.
  return withLock(file, "config", async () => {
    const seen = has(await read());
    if (seen) return { hook_token: seen };
    const hook_token = newHookToken();
    await writeToken(home, hook_token);
    return { hook_token };
  });
}
