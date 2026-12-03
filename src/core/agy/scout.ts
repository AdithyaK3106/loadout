import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { killTree, startProcess } from "../../platform/spawn";
import { type Os, realOs } from "../../platform/paths";
import { z } from "zod";
import { SCOUT_SYSTEM, type ScoutFn } from "../scout";
import { IntentPlanSchema } from "../types";
import { stateDir } from "./paths";

const { $schema: _, ...SCHEMA } = z.toJSONSchema(IntentPlanSchema, { unrepresentable: "any" });
export const SCOUT_MODEL = "gemini-4-hydrogen-low";
const short = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 120);

// The user's own `agy` in print mode, from an empty folder so no project rules or hooks reach it. The request goes in on
// stdin: the add-on index is too long for a Windows command line. LOADOUT_AGY_SCOUT stops loadout's own hooks from recursing.
export const agyScout = (o: { os?: Os; bin?: string; timeoutMs?: number } = {}): ScoutFn => async (context) => {
  const os = o.os ?? realOs();
  const cwd = join(stateDir(os), "scout");
  await mkdir(cwd, { recursive: true });
  const env = { ...(os.env as Record<string, string>), LOADOUT_AGY_SCOUT: "1" };
  const ms = o.timeoutMs ?? 40_000;
  let child: ReturnType<typeof startProcess>;
  try {
    child = startProcess(o.bin ?? os.env.LOADOUT_AGY_BIN ?? "agy", ["--model", SCOUT_MODEL, "--disable-slash-commands", "-p=", "--input-format", "stream-json", "--output-format", "stream-json", "--json-schema", JSON.stringify(SCHEMA), "--print-timeout", `${Math.ceil(ms / 1000)}s`], { os: { ...os, cwd }, env });
  } catch {
    return { why: "agy could not be started" };
  }
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      if (child.pid) void killTree(child.pid, os).catch(() => {});
      resolve({ why: "timed out" });
    }, ms);
    child.stdout!.setEncoding("utf8").on("data", (d) => (out += d));
    child.stdout!.on("error", () => {});
    child.stderr?.setEncoding("utf8").on("data", (d) => (err += d));
    child.stderr?.on("error", () => {});
    child.on("error", (e) => (clearTimeout(timer), resolve({ why: `spawn failed: ${short(e.message)}` })));
    child.on("close", () => {
      clearTimeout(timer);
      for (const line of out.split("\n").reverse()) {
        try {
          const j = JSON.parse(line) as { event?: string; result?: { status?: string; structured_output?: unknown; error?: string } };
          if (j.event !== "result") continue;
          const r = j.result;
          return resolve(r?.structured_output && typeof r.structured_output === "object" ? { value: r.structured_output, costUsd: 0 } : { why: `no structured answer (${short(String(r?.error ?? r?.status ?? ""))})` });
        } catch {}
      }
      resolve({ why: `no result: ${short(err || out)}` });
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(`${JSON.stringify({ event: "user", message: { content: `${SCOUT_SYSTEM}\nUse no tools.\n\n${JSON.stringify(context)}` } })}\n`);
  });
};
