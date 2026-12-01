import { expect, test } from "bun:test";
import path from "node:path";
import { Glob } from "bun";
import { loadLexicon } from "../../../src/core/lexicon";
import { decide, tokens, type SkipState } from "../../../src/core/smartskip";

const root = path.resolve(import.meta.dir, "../../..");
const lex = await loadLexicon(path.join(root, "registry/lexicon.yaml"));
const terms = new Set(["postgres", "stripe"]);
const st = (o: Partial<SkipState> = {}): SkipState => ({ vocab: [], cronPrompts: [], ...o });
const d = (p: string, s = st()) => decide(p, s, lex, terms);
const skip = (reason: "machine" | "followup") => ({ kind: "skip" as const, reason });

async function s4Prompts(): Promise<string[]> {
  const out: string[] = [];
  for await (const f of new Glob("evals/fixtures/S4/**/*.hooks.jsonl").scan({ cwd: root, absolute: true }))
    for (const line of (await Bun.file(f).text()).split("\n").filter(Boolean)) {
      const r = JSON.parse(line);
      if (r.event === "UserPromptSubmit") out.push(JSON.parse(r.stdin).prompt);
    }
  return out;
}

test("S4 wrapper-tag prompts skip as machine", async () => {
  const machine = (await s4Prompts()).filter((p) => /^<(task-notification|cross-session-message)/.test(p));
  expect(machine.length).toBeGreaterThan(0);
  for (const p of machine) expect(d(p)).toEqual(skip("machine"));
});

test("S4 plain user prompts are not machine", async () => {
  const plain = (await s4Prompts()).filter((p) => !p.startsWith("<"));
  expect(plain.length).toBeGreaterThan(0);
  for (const p of plain) expect(d(p)).not.toEqual(skip("machine"));
});

test("cron prompt skips as machine", () => {
  const p = "check the build and report back on anything that is failing right now please";
  expect(d(p, st({ cronPrompts: [p] }))).toEqual(skip("machine"));
  expect(d(p)).toEqual({ kind: "route" });
});

test.each(["thanks", "ok do it", "looks good, ship it"])("follow-up %p", (p) => {
  expect(d(p)).toEqual(skip("followup"));
});

test("task verb routes", () => expect(d("fix the login bug")).toEqual({ kind: "route" }));

test("new registry term routes, known vocab skips", () => {
  expect(d("what about postgres")).toEqual({ kind: "route" });
  expect(d("what about postgres", st({ vocab: ["postgres"] }))).toEqual(skip("followup"));
});

test("16-word English chat without task verb routes", () => {
  expect(d("well that is all fine and good but I was just wondering how you feel today")).toEqual({ kind: "route" });
});

test("12/13 token boundary for English chat", () => {
  const twelve = "well that is all fine and good but I was just so";
  expect(tokens(twelve).length).toBe(12);
  expect(d(twelve)).toEqual(skip("followup"));
  expect(d(twelve + " sure")).toEqual({ kind: "route" });
});

test("non-spaced scripts count ceil(chars/2) words", () => {
  expect(d("请帮我创建一个新的数据库表")).toEqual({ kind: "route" });
  expect(d("好的")).toEqual(skip("followup"));
});

test("non-English", () => {
  expect(d("ja bitte")).toEqual(skip("followup"));
  expect(d("Bitte erstelle eine neue Datenbank Tabelle")).toEqual({ kind: "route" });
});

test("p95 of 1000 decide calls < 1 ms", () => {
  const ps = ["fix the login bug", "thanks", "what about postgres", "ok do it please now"];
  const t: number[] = [];
  for (let i = 0; i < 1000; i++) {
    const a = performance.now();
    d(ps[i % 4]);
    t.push(performance.now() - a);
  }
  t.sort((x, y) => x - y);
  expect(t[949]).toBeLessThan(1);
});

test("standing instructions skip; questions route unless marked !raw (DOGFOOD #45)", () => {
  expect(d("From now onwards keep a track on how the loadout works and note anything odd in the log file")).toEqual(skip("followup"));
  expect(decide("what are all the skills that the loadout can see", st(), lex, new Set(["skills"]))).toEqual({ kind: "route" });
  expect(d("how does loadout pick skills for a prompt and which settings does it read")).toEqual({ kind: "route" });
  expect(d("fix the loadout scout so it reads the lock file and handles errors")).toEqual({ kind: "route" });
});

test("question-shaped or standing prompts that carry a task still route", () => {
  expect(d("Could you look at why the loadout gateway drops requests and patch it")).toEqual({ kind: "route" });
  expect(d("From now on, fix every failing test you see before moving on")).toEqual({ kind: "route" });
  expect(d("Can you keep fixing the loadout scout until the tests pass")).toEqual({ kind: "route" });
});

test("p1r2: requests and bug reports that name loadout route; task-verb standing rules route", () => {
  for (const p of ["Can you stop loadout from skipping prompts", "Could you help with debugging the loadout guard?", "Could you show me why loadout denies git diff", "Is loadout setting the wrong effort?", "What is wrong with the loadout guard?", "How does loadout handle this? It looks broken"])
    expect(d(p)).toEqual({ kind: "route" });
  for (const p of ["From now on use TDD for the loadout gateway rewrite", "Going forward use bun test and write tests first", "From now on, when you refactor the parser, add tests"])
    expect(d(p)).toEqual({ kind: "route" });
  expect(d("Going forward keep tracking how loadout behaves and note it in the log")).toEqual(skip("followup"));
});

test("'update' is a task, not upkeep", () => {
  expect(d("From now on update the router to skip questions").kind).not.toBe("skip");
});
