import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../platform/fsx";
import { withLock } from "../platform/locks";

// ARCH §7.7. Aliases only, never full model ids.
export const MODELS = ["opus", "sonnet", "haiku"] as const;
export type Model = (typeof MODELS)[number];
const DOWN: Record<string, Model | undefined> = { opus: "sonnet", sonnet: "haiku" };
const WEEK = 7 * 86_400_000;

// The error text Claude Code reports when a model does not exist or is not allowed (spike S17).
const MODEL_ERROR = /issue with the selected model|may not exist or you may not have access|error type model_not_found/i;
export const isModelError = (text: string) => MODEL_ERROR.test(text);

// The same alias can mean different things on another provider, so availability is kept per provider setup.
export const fingerprint = (env: Record<string, string | undefined>) =>
  createHash("sha256").update(["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"].map((k) => `${k}=${env[k] ?? ""}`).join("\n")).digest("hex").slice(0, 12);

type Store = Record<string, Record<string, { until: number }>>;
const file = (home: string) => join(home, "state", "models.json");
const read = async (home: string, strict = false): Promise<Store> => {
  try {
    const v = (await readJsonWithBak<Store>(file(home)))?.value;
    return v && typeof v === "object" ? v : {};
  } catch (e) {
    if (strict) throw e; // never overwrite a file that exists but cannot be read
    return {};
  }
};

export async function markUnavailable(home: string, fp: string, model: string, now: number): Promise<void> {
  if (!MODELS.includes(model as Model)) return;
  await mkdir(join(home, "state"), { recursive: true });
  await withLock(file(home), "models", async () => {
    const s = await read(home, true);
    (s[fp] ??= {})[model] = { until: now + WEEK };
    await writeJsonAtomic(file(home), s);
  });
}

// The model to use now: the wanted one, or the next one down while it is marked unavailable. `changed` says it moved.
export async function availableModel(home: string, fp: string, want: string, now: number): Promise<{ model: string; changed: boolean }> {
  const s = (await read(home))[fp] ?? {};
  let m = want;
  while (s[m] && s[m]!.until > now && DOWN[m]) m = DOWN[m]!;
  return { model: m, changed: m !== want };
}
