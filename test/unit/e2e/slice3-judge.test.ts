import { expect, test } from "bun:test";
import { judgeSlice3 } from "../../e2e/slice3";

const ev = (t: string) => ({ events: [{ t }], mcpCalls: [], linksDuring: [], linksAfter: [] });
test("go with summary and mode line", () => expect(judgeSlice3(ev("[loadout] Plan pl_1 applied (small).\nModes on: ponytail — less code")).verdict).toBe("go"));
test("no-go without a mode line", () => expect(judgeSlice3(ev("[loadout] Plan pl_1 applied (small).")).notes[0]).toContain("no Modes on"));
test("no-go without a summary", () => expect(judgeSlice3(ev("")).verdict).toBe("no-go"));
