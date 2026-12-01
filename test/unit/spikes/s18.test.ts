import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { judgeS18 } from "../../spikes/s18";

// Real S10 foreground-arm record (Claude Code 2.1.323), D-07.
const dir = join(import.meta.dir, "../../../evals/fixtures/S10/linux-x64-2.1.323/run1");
const fgResponse = (): unknown => {
  const lines = readFileSync(join(dir, "foreground.hooks.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const h = lines.find((l) => l.event === "PostToolUse" && /^(Agent|Task)$/.test(JSON.parse(l.stdin).tool_name));
  return JSON.parse(h.stdin).tool_response;
};
const ACK = { isAsync: true, status: "async_launched" };

describe("s18 judge", () => {
  test("launch-ack is no-go, object or JSON string", () => {
    for (const r of [ACK, JSON.stringify(ACK)]) expect(judgeS18([r])).toEqual({ verdict: "no-go", responseKind: "launch-ack" });
  });
  test("real S10 foreground response is go", () => {
    expect(judgeS18([fgResponse()])).toEqual({ verdict: "go", responseKind: "final" });
  });
});
