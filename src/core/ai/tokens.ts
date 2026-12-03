import { createHash, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import { withLock } from "../../platform/locks";

// SIMPLIFY §6: consent lives in loadout. A token is one-time, lasts 10 minutes and is tied to the exact plan it came with.
export type TokenKind = "fix" | "review" | "update" | "uninstall";
export const TOKEN_MS = 10 * 60_000;
type Store = Record<string, { kind: TokenKind; plan: string; until: number }>;
const file = (home: string) => join(home, "state", "tokens.json");
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

async function change<T>(home: string, now: number, fn: (s: Store) => T): Promise<T> {
  await mkdir(join(home, "state"), { recursive: true });
  return withLock(file(home), "tokens", async () => {
    const s = ((await readJsonWithBak<Store>(file(home)).catch(() => undefined))?.value ?? {}) as Store;
    const r = fn(s);
    // Expired ones are kept one more TOKEN_MS so the caller can be told "expired".
    for (const [k, v] of Object.entries(s)) if (v.until + TOKEN_MS < now) delete s[k];
    await writeJsonAtomic(file(home), s);
    return r;
  });
}

export async function createToken(home: string, kind: TokenKind, plan: unknown, now = Date.now()): Promise<string> {
  const t = randomBytes(12).toString("hex");
  await change(home, now, (s) => void (s[t] = { kind, plan: hash(plan), until: now + TOKEN_MS }));
  return t;
}

export function takeToken(home: string, kind: TokenKind, token: string, plan: unknown, now = Date.now()): Promise<"ok" | "unknown" | "expired" | "changed"> {
  return change(home, now, (s) => {
    const e = Object.hasOwn(s, token) ? s[token] : undefined;
    if (!e || e.kind !== kind) return "unknown";
    delete s[token];
    return e.until < now ? "expired" : e.plan !== hash(plan) ? "changed" : "ok";
  });
}
