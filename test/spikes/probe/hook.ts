import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { appendLine } from "../../../src/platform/fsx";

const CAP = 1_048_576;

export const SECRET_NAME = /TOKEN|KEY|SECRET|AUTH|PASS|CRED/i;
export const REDACTED = "<redacted>";

export function envDump(env: Record<string, string | undefined>, prefixes: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || !prefixes.some((p) => k.startsWith(p))) continue;
    out[k] = SECRET_NAME.test(k) || v.includes("sk-ant-") ? REDACTED : v;
  }
  return out;
}

// win32 only: the window handle a hook child owns, as S11 evidence (D-09). ffi failure is reported, never hidden.
export async function consoleState(): Promise<{ hwnd: number; visible: boolean } | "ffi-unavailable" | undefined> {
  if (process.platform !== "win32") return undefined;
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const k = dlopen("kernel32.dll", { GetConsoleWindow: { args: [], returns: FFIType.ptr } });
    const u = dlopen("user32.dll", { IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.i32 } });
    const h = k.symbols.GetConsoleWindow();
    const hwnd = h ? Number(h) : 0;
    return { hwnd, visible: hwnd !== 0 && u.symbols.IsWindowVisible(h) !== 0 };
  } catch {
    return "ffi-unavailable";
  }
}

export async function readHookOut(dir: string, event: string): Promise<string | undefined> {
  try {
    return await readFile(join(dir, `hook-out.${event}.json`), "utf8");
  } catch {
    return undefined;
  }
}

export async function runHook(event: string, dir: string, opts: { envAllow?: string[] } = {}): Promise<void> {
  const t0 = performance.now();
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  // keep draining past the cap so the writer never blocks
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    const room = CAP - size;
    if (room <= 0) {
      truncated = true;
      continue;
    }
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (part.length < chunk.length) truncated = true;
    chunks.push(part);
    size += part.length;
  }
  const stdin = Buffer.concat(chunks).toString("utf8");
  const con = await consoleState();
  const argv = process.argv.slice(2);
  const ti = argv.indexOf("--tag");
  await appendLine(
    join(dir, "hooks.jsonl"),
    JSON.stringify({
      ts: new Date().toISOString(),
      kind: "hook",
      event,
      stdin,
      truncated,
      durationMs: performance.now() - t0,
      uptimeMs: process.uptime() * 1000,
      ...(con !== undefined ? { console: con } : {}),
      argv,
      tag: ti >= 0 ? (argv[ti + 1] ?? null) : null,
      msystem: process.env.MSYSTEM ?? null,
      shell: process.env.SHELL ?? null,
      ...(opts.envAllow ? { env: envDump(process.env, opts.envAllow) } : {}),
    }),
  );
  const out = await readHookOut(dir, event);
  if (out !== undefined) await new Promise<void>((r) => process.stdout.write(out, () => r()));
}
