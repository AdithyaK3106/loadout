import { describe, expect, test } from "bun:test";
import path from "node:path";
import { z } from "zod";
import { readLedger, type LedgerEntry } from "../../spikes/harness/ledger";

const ROOT = path.resolve(import.meta.dir, "../../..");
const NAMES = [
  "mcp_tool_hooks",
  "agent_hooks",
  "skills_watch",
  "agents_watch",
  "subagent_effort",
  "subagent_isolation",
  "mcp_list_changed",
  "hook_once",
];
const ver = z.string().regex(/^\d+\.\d+\.\d+$/);
const feature = z
  .object({
    required: z.boolean(),
    fallback: z.string().min(1),
    evidence: z.array(z.string().regex(/^S\d+$/)),
    // "S8:continueFallback" = ledger spike S8, numbers.verdicts.continueFallback must be go
    fallbackEvidence: z.array(z.string().regex(/^S\d+:[A-Za-z]+$/)),
    // false = the fallback is unproven; true needs fallbackEvidence (WR-07)
    fallbackProven: z.boolean(),
    tested: z.object({ claudeCode: z.array(ver), os: z.array(z.enum(["linux", "darwin", "win32"])) }).strict(),
    note: z.string(),
  })
  .strict();
const schema = z
  .object({
    version: z.literal(1),
    minClaudeCode: ver,
    minClaudeCodeEvidence: z.string().min(1),
    features: z.record(z.string(), feature),
  })
  .strict();

const features = schema.parse(await Bun.file(path.join(ROOT, "evals/features.json")).json());
const { ledger } = await readLedger(path.join(ROOT, "evals/ledger.json"));
const entries: LedgerEntry[] = ledger.entries;
// The fallback rules are for Phase 0 platform spikes; e2e entries (E2E-*) record product results and carry no fallback.
const spikes = entries.filter((e) => /^S\d+$/.test(e.spike));
const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

describe("features.json vs ledger", () => {
  test("all ARCH 12.2 features present", () => {
    for (const n of NAMES) expect(features.features[n]).toBeDefined();
  });

  test("D-13a: exactly mcp_tool_hooks and agent_hooks are required", () => {
    const req = Object.entries(features.features).filter(([, f]) => f.required).map(([k]) => k).sort();
    expect(req).toEqual(["agent_hooks", "mcp_tool_hooks"]);
  });

  test("evidence exists in the ledger at a tested version", () => {
    for (const [name, f] of Object.entries(features.features)) {
      for (const id of f.evidence) {
        const hit = entries.some((e) => e.spike === id && f.tested.claudeCode.includes(e.claudeCode));
        expect(hit, `${name}: ${id}`).toBe(true);
      }
    }
  });

  test("a claim names its versions and OSes", () => {
    for (const [name, f] of Object.entries(features.features)) {
      if (f.evidence.length || f.fallbackEvidence.length) {
        expect(f.tested.os.length, `${name}: tested.os`).toBeGreaterThan(0);
        expect(f.tested.claudeCode.length, `${name}: tested.claudeCode`).toBeGreaterThan(0);
      }
    }
  });

  // go at a tested Claude Code version on this OS (or an osIndependent linux go); extra checks per call.
  const goOn = (f: (typeof features.features)[string], spike: string, os: string, extra: (e: LedgerEntry) => boolean = (e) => e.result === "go") =>
    entries.some((e) => e.spike === spike && f.tested.claudeCode.includes(e.claudeCode) && extra(e) && (e.os === os || (e.os === "linux" && !!e.osIndependent)));

  test("evidence is go on every claimed os at a tested version (or an osIndependent linux go)", () => {
    for (const [name, f] of Object.entries(features.features)) {
      for (const id of f.evidence) for (const os of f.tested.os) expect(goOn(f, id, os), `${name}: ${id} on ${os}`).toBe(true);
    }
  });

  test("fallbackProven matches fallbackEvidence, and every proof arm is go on every claimed os", () => {
    for (const [name, f] of Object.entries(features.features)) {
      expect(f.fallbackProven, `${name}: fallbackProven`).toBe(f.fallbackEvidence.length > 0);
      for (const ev of f.fallbackEvidence) {
        const [id, arm] = ev.split(":") as [string, string];
        for (const os of f.tested.os)
          expect(goOn(f, id, os, (e) => (e.numbers as { verdicts?: Record<string, string> }).verdicts?.[arm] === "go"), `${name}: ${ev} on ${os}`).toBe(true);
      }
    }
  });

  test("empty evidence only when not required and noted", () => {
    for (const [name, f] of Object.entries(features.features)) {
      if (f.evidence.length === 0) {
        expect(f.required, name).toBe(false);
        expect(f.note.length, name).toBeGreaterThan(0);
      }
    }
  });

  test("D-14: minClaudeCode is the oldest tested version and is in the ledger", () => {
    const all = Object.values(features.features).flatMap((f) => f.tested.claudeCode).sort(cmp);
    expect(features.minClaudeCode).toBe(all[0]!);
    expect(entries.some((e) => e.claudeCode === features.minClaudeCode)).toBe(true);
  });

  test("no-go spikes whose fallback has no recorded go arm are exactly the known open gaps", () => {
    // S13: the file-backend fallback is covered by unit tests (secrets-file.test.ts), not by a ledger arm.
    // S18: the fallback (deferred delivery after async_launched) is proven by S10, not by an S18 arm.
    const KNOWN_UNPROVEN = ["S13", "S18"];
    const unproven = new Set<string>();
    for (const e of spikes) {
      const v = (e.numbers as { verdicts?: Record<string, string> }).verdicts ?? {};
      if (e.result === "no-go" && !Object.entries(v).some(([k, r]) => /Fallback$/.test(k) && r === "go")) unproven.add(e.spike);
    }
    expect([...unproven].sort()).toEqual(KNOWN_UNPROVEN);
  });

  test("ledger has nothing pending and every no-go has a fallback", () => {
    for (const e of spikes) {
      expect(e.pending, `${e.spike} ${e.os}`).toEqual([]);
      if (e.result === "no-go") expect(e.fallback, `${e.spike} ${e.os}`).toBeTruthy();
    }
  });
});
