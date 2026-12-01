import { expect, test } from "bun:test";
import { decodeKey, newPicker, pick, render, step, type Key, type Row, type Tty } from "../../../src/core/add/picker";

const rows = (): Row[] => [
  { id: "plugin:a", group: "Your plugins", label: "alpha", note: "2 skills", on: true, children: [{ id: "x", label: "ex", on: true }, { id: "y", label: "why", on: true }] },
  { id: "plugin:b", group: "Your plugins", label: "sales", note: "36 skills", warn: "loses: connectors", on: false },
  { id: "cat:t", group: "Loadout catalog", label: "tdd", on: false },
];
const press = (keys: Key[]) => keys.reduce((s, k) => step(s, k), newPicker(rows()));
const on = (s: ReturnType<typeof press>) => s.rows.map((r) => r.on);

test("space toggles the row under the cursor; the cursor wraps and skips headings", () => {
  expect(on(press(["space"]))).toEqual([false, false, false]);
  expect(on(press(["down", "down", "space"]))).toEqual([true, false, true]);
  expect(on(press(["down", "down", "down", "space"]))).toEqual([false, false, false]);
  expect(on(press(["up", "space"]))).toEqual([true, false, true]);
});

test("a plugin opens to single skills; partly ticked shows [-]; left closes", () => {
  const s = press(["right", "down", "space"]);
  expect(s.rows[0]!.children!.map((c) => c.on)).toEqual([false, true]);
  expect(s.rows[0]!.on).toBe(true);
  const text = render(s, { rows: 30, cols: 80 }).join("\n");
  expect(text).toContain("[-] alpha");
  expect(text).toContain("ex");
  expect(render(step(s, "left"), { rows: 30, cols: 80 }).join("\n")).not.toContain("why");
  const off = press(["right", "down", "space", "down", "space"]);
  expect(off.rows[0]!.on).toBe(false);
});

test("a ticks everything that loses nothing, and never a row with a warning", () => {
  expect(on(press(["space", "all"]))).toEqual([true, false, true]);
});

test("enter applies and quit quits", () => {
  expect(press(["enter"]).done).toBe("apply");
  expect(press(["quit"]).done).toBe("quit");
});

test("render fits the terminal, truncates with … and keeps the cursor line visible", () => {
  const many: Row[] = Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, group: "Your skills", label: `skill-number-${i}-with-a-very-long-name`, on: false }));
  let s = newPicker(many);
  for (let i = 0; i < 30; i++) s = step(s, "down");
  const out = render(s, { rows: 10, cols: 24 });
  expect(out.length).toBeLessThanOrEqual(10);
  for (const l of out) expect(l.length).toBeLessThanOrEqual(23);
  expect(out.some((l) => l.startsWith("> [ ] skill-number-30"))).toBe(true);
  expect(out.some((l) => l.endsWith("…"))).toBe(true);
});

test("terminal bytes decode to keys", () => {
  expect(["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\x03", " ", "\r", "q", "a", "y", "x"].map(decodeKey))
    .toEqual(["up", "down", "right", "left", "quit", "space", "enter", "quit", "all", "yes", undefined]);
});

const fake = (chunks: string[]): Tty & { out: string[] } => {
  const out: string[] = [];
  return { out, next: async () => chunks.shift(), write: (s) => void out.push(s), size: () => ({ rows: 30, cols: 80 }), close() {} };
};

test("pick returns the new ticks on enter, nothing on quit or when the terminal goes away", async () => {
  expect((await pick(rows(), fake([" ", "\r"])))!.map((r) => r.on)).toEqual([false, false, false]);
  expect(await pick(rows(), fake(["q"]))).toBeUndefined();
  expect(await pick(rows(), fake([]))).toBeUndefined();
});
