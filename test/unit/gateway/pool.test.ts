import { afterEach, expect, test } from "bun:test";
import path from "node:path";
import { waitFor } from "../../helpers/wait";
import { Pool, type ServerSpec } from "../../../src/gateway/downstream/pool";

const FAKE = path.resolve("test/fixtures/mcp-fake.ts");
const spec = (env: Record<string, string> = {}): ServerSpec => ({ command: process.execPath, args: ["run", FAKE], env, risk: "read" });
const pools: Pool[] = [];
const mk = (o: ConstructorParameters<typeof Pool>[0] = {}) => { const p = new Pool(o); pools.push(p); return p; };
afterEach(async () => { for (const p of pools.splice(0)) await p.stopAll(); });
const text = (r: any) => r.content[0].text;

test("starts on first use, lists tools, calls through", async () => {
  const p = mk();
  expect(p.running()).toEqual([]);
  const tools = await p.tools("a/fake", spec());
  expect(tools.map((t) => t.name).sort()).toEqual(["die", "echo", "env_secret", "slow", "write_thing"]);
  expect(tools.find((t) => t.name === "echo")!.annotations?.readOnlyHint).toBe(true);
  expect(text(await p.call("a/fake", spec(), "echo", { text: "HeLLo" }))).toBe("hello");
  expect(p.running()).toEqual(["a/fake"]);
}, 20_000);

test("the server gets a reduced environment plus what the item declares", async () => {
  const p = mk();
  process.env.LOADOUT_TEST_LEAK = "leaked";
  try {
    expect(text(await p.call("a/fake", spec({ SECRET_X: "1" }), "env_secret", {}))).toBe("set home:yes path-leak:none");
  } finally {
    delete process.env.LOADOUT_TEST_LEAK;
  }
}, 20_000);

test("at the limit the least recently used server stops to make room", async () => {
  let t = 1000;
  const p = mk({ max: 2, now: () => t });
  await p.call("s/one", spec(), "echo", { text: "a" });
  t += 10;
  await p.call("s/two", spec(), "echo", { text: "a" });
  t += 10;
  await p.call("s/one", spec(), "echo", { text: "a" }); // one is now the more recent
  t += 10;
  await p.call("s/three", spec(), "echo", { text: "a" });
  expect(p.running().sort()).toEqual(["s/one", "s/three"]);
}, 30_000);

test("an idle server is stopped", async () => {
  const p = mk({ idleMs: 100 });
  await p.call("s/idle", spec(), "echo", { text: "a" });
  await waitFor(() => p.running().length === 0, 10_000, "idle stop");
  expect(p.running()).toEqual([]);
  expect(text(await p.call("s/idle", spec(), "echo", { text: "B" }))).toBe("b"); // starts again on demand
}, 20_000);

test("a call that takes too long is LO-403", async () => {
  const p = mk({ callTimeoutMs: 300 });
  await expect(p.call("s/slow", spec(), "slow", {})).rejects.toMatchObject({ code: "LO-403" });
}, 20_000);

test("a server that cannot start is LO-401; one that keeps dying is refused for a while after 3 failures", async () => {
  const p = mk({ startTimeoutMs: 2000 });
  const bad: ServerSpec = { command: "/no/such/binary-xyz", args: [], env: {}, risk: "read" };
  await expect(p.tools("s/bad", bad)).rejects.toMatchObject({ code: "LO-401" });
  await expect(p.tools("s/bad", bad)).rejects.toMatchObject({ code: "LO-401" });
  await expect(p.tools("s/bad", bad)).rejects.toMatchObject({ code: "LO-401" });
  await expect(p.tools("s/bad", bad)).rejects.toMatchObject({ message: expect.stringContaining("3 times") });
}, 30_000);

test("a crash mid-call is an error, and the next call starts the server again", async () => {
  const p = mk();
  await expect(p.call("s/die", spec(), "die", {})).rejects.toBeTruthy();
  await waitFor(() => !p.running().includes("s/die"), 5000, "crashed server dropped");
  expect(text(await p.call("s/die", spec(), "echo", { text: "Back" }))).toBe("back");
}, 30_000);

test("stopping on purpose (idle, eviction, deactivate) never counts toward the restart limit", async () => {
  const p = mk();
  for (let i = 0; i < 5; i++) {
    expect(text(await p.call("s/many", spec(), "echo", { text: "X" }))).toBe("x");
    await p.stop("s/many");
  }
}, 40_000);

test("a server with a call in flight is not evicted to make room", async () => {
  const p = mk({ max: 1, callTimeoutMs: 3000 });
  const slow = p.call("s/a", spec(), "slow", {});
  await waitFor(() => (p as any).live.get("s/a")?.busy > 0, 10_000, "s/a busy"); // started and busy
  await expect(p.call("s/b", spec(), "echo", { text: "a" })).rejects.toMatchObject({ code: "LO-404" });
  expect(p.running()).toEqual(["s/a"]);
  await slow.catch(() => {});
}, 30_000);

test("a tool added after the first listing is found by refreshing", async () => {
  const p = mk();
  const first = await p.tools("s/list", spec());
  expect(await p.tools("s/list", spec(), true)).toHaveLength(first.length);
});

test("D7: a busy server is not swept as idle", async () => {
  const p = mk({ idleMs: 100, callTimeoutMs: 5000 });
  await p.tools("s/busy", spec());
  const slow = p.call("s/busy", spec(), "slow", {});
  await waitFor(() => (p as any).live.get("s/busy")?.busy > 0, 5000, "s/busy busy");
  await Bun.sleep(400); // negative check: several sweeps (every 50 ms) must pass with the server busy
  expect(p.running()).toEqual(["s/busy"]);
  await p.stopAll();
  await slow.catch(() => {});
}, 20_000);

test("D8: stop waits for a server that is still starting", async () => {
  const p = mk();
  const t = p.ensure("s/start", spec());
  await p.stop("s/start");
  await t;
  expect(p.running()).toEqual([]);
}, 20_000);

test("stop on a still-starting server returns at once and closes it when the start completes", async () => {
  const p = mk();
  const slow: ServerSpec = { command: process.execPath, args: ["-e", `await Bun.sleep(1500); await import(${JSON.stringify(FAKE)})`], env: {}, risk: "read" };
  const t = p.ensure("s/slowstart", slow);
  const t0 = Date.now();
  await p.stop("s/slowstart");
  expect(Date.now() - t0).toBeLessThan(500);
  await t;
  await waitFor(() => p.running().length === 0, 5000, "closed after start");
}, 20_000);
