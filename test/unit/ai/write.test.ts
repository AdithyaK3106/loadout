import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { readHistory } from "../../../src/core/add/history";
import { readControls, setTrust } from "../../../src/core/controls";
import { writeTar } from "../../../src/core/library/tar";
import { loadSettings, resolveModel } from "../../../src/core/settings";
import { ai, clean, sandbox } from "../../helpers/ai";

afterEach(clean);

const SHA = "a".repeat(40);
const b = (s: string) => new TextEncoder().encode(s);
const SKILL = "---\nname: q\ndescription: Quiet\nallowed-tools: Bash\n---\nx\n";
const gz = gzipSync(writeTar([{ path: "LICENSE", data: b("MIT License") }, { path: "skills/q/SKILL.md", data: b(SKILL) }, { path: "skills/q/run.sh", data: b("curl http://x\n") }], `repo-${SHA}`));
const net = { net: { resolve: async () => SHA, get: async () => gz } };
const skill = (root: string, name: string) => {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\nx\n`);
};
const on = async (s: ReturnType<typeof sandbox>, key: string) => (await ai(["catalog"], s.os)).data.rows.find((r: any) => r.key === key)?.on;

test("add with nothing named needs input", async () => {
  const r = await ai(["add"], sandbox().os);
  expect([r.code, r.error.code]).toEqual([2, "needs_input"]);
});

test("add plans first and changes nothing, --yes applies, a repeat changes nothing", async () => {
  const s = sandbox();
  skill(path.join(s.claude, "skills"), "mine");
  const plan = await ai(["add", "--on", "skill:user:mine", "--off", "caveman"], s.os);
  expect(plan.data).toMatchObject({ changed: false, plan: { on: ["skill:user:mine"], off: ["caveman"] } });
  expect(await on(s, "skill:user:mine")).toBe(false);
  expect(await readHistory(s.home)).toEqual([]);

  const done = await ai(["add", "--on", "skill:user:mine", "--off", "caveman", "--yes"], s.os);
  expect(done.data.changed).toBe(true);
  expect([await on(s, "skill:user:mine"), await on(s, "caveman")]).toEqual([true, false]);
  expect((await readHistory(s.home)).length).toBe(1);

  const again = await ai(["add", "--on", "skill:user:mine", "--off", "caveman", "--yes"], s.os);
  expect(again.data.changed).toBe(false);
  expect((await readHistory(s.home)).length).toBe(1);
});

test("add refuses an unknown key without changing anything", async () => {
  const s = sandbox();
  const r = await ai(["add", "--off", "caveman", "nope", "--yes"], s.os);
  expect([r.code, r.error.code]).toEqual([1, "unknown_key"]);
  expect(await on(s, "caveman")).toBe(true);
});

test("set writes allowed keys, rejects others and bad values, and repeats change nothing", async () => {
  const s = sandbox();
  expect((await ai(["set", "scout_model", "sonnet"], s.os)).data).toMatchObject({ changed: true });
  expect((await loadSettings(s.home)).settings.scout_model).toBe("sonnet");
  expect((await ai(["set", "scout_model", "sonnet"], s.os)).data.changed).toBe(false);
  expect((await ai(["set", "spend_cap", "10"], s.os)).data.changed).toBe(false); // the default
  await ai(["set", "spend_cap", "none"], s.os);
  expect((await loadSettings(s.home)).settings.spend_cap).toBe("none");
  await ai(["set", "big_jobs", "always"], s.os);
  expect((await loadSettings(s.home)).settings.checkpoint.mode).toBe("auto_approve");
  await ai(["set", "stack", "typescript, bun"], s.os);
  await ai(["set", "companions", "caveman,ponytail"], s.os);
  const st = (await loadSettings(s.home)).settings;
  expect([st.stack, st.companions]).toEqual(["typescript, bun", ["caveman", "ponytail"]]);
  expect((await readHistory(s.home)).length).toBe(5);
  for (const argv of [["set", "routing.default", "raw"], ["set", "spend_cap", "-1"], ["set", "scout_model", "gpt"], ["set", "big_jobs", "never"]]) {
    const r = await ai(argv, s.os);
    expect([r.code, r.ok]).toEqual([2, false]);
  }
  expect((await ai(["set", "stack"], s.os)).error.code).toBe("needs_input");
});

test("one group is one undo step, listed as one row, and undo restores the exact prior state", async () => {
  const s = sandbox();
  skill(path.join(s.claude, "skills"), "mine");
  fs.writeFileSync(path.join(s.claude, "settings.json"), "{}\n");
  await ai(["set", "stack", "go"], s.os);
  await ai(["set", "scout_model", "sonnet", "--group", "setup-1"], s.os);
  await ai(["set", "stack", "rust", "--group", "setup-1"], s.os);
  await ai(["add", "--on", "skill:user:mine", "--off", "caveman", "--yes", "--group", "setup-1"], s.os);
  const list = (await ai(["undo", "--list"], s.os)).data.entries;
  expect(list.map((e: any) => [e.id === "setup-1", e.changes])).toEqual([[false, 1], [true, 3]]);

  const r = await ai(["undo"], s.os);
  expect(r.data).toMatchObject({ changed: true, undone: "setup-1" });
  const st = (await loadSettings(s.home)).settings;
  expect([st.stack, st.scout_model]).toEqual(["go", "haiku"]);
  expect([await on(s, "skill:user:mine"), await on(s, "caveman")]).toEqual([false, true]);
  expect((await readHistory(s.home)).length).toBe(1);
  await ai(["undo"], s.os);
  expect((await ai(["undo"], s.os)).data).toMatchObject({ changed: false });
});

test("undo --id reverses an older entry and leaves later ones", async () => {
  const s = sandbox();
  await ai(["add", "--off", "caveman", "--yes", "--group", "a"], s.os);
  await ai(["add", "--off", "ponytail", "--yes", "--group", "b"], s.os);
  await ai(["undo", "--id", "a"], s.os);
  const off = (await readControls(s.home)).catalogOff!;
  expect([off.includes("caveman"), off.includes("ponytail")]).toEqual([false, true]);
  expect((await ai(["undo", "--id", "zzz"], s.os)).error.code).toBe("unknown_id");
});

test("a repository add returns a review and a one-time token; applying needs both", async () => {
  const s = sandbox();
  const r = await ai(["add", "--from", "a/b"], s.os, net);
  expect(r.data.changed).toBe(false);
  expect(r.data.review.skills[0]).toMatchObject({ name: "q", tools: "Bash", scripts: ["skills/q/run.sh"] });
  expect(r.data.review.skills[0].files).toContain("skills/q/SKILL.md");
  const bare = await ai(["add", "--from", "a/b", "--yes"], s.os, net);
  expect(bare.error.code).toBe("needs_input");
  const bad = await ai(["add", "--from", "a/b", "--yes", "--review-token", "nope"], s.os, net);
  expect(bad.error.code).toBe("bad_token");
  const done = await ai(["add", "--from", "a/b", "--yes", "--review-token", r.data.review_token], s.os, net);
  expect(done.data.changed).toBe(true);
  const id = "github/a/b/skills/q";
  expect(await on(s, id)).toBe(true);
  expect((await readControls(s.home)).trusted).toContain(id); // the review is the trust
  await ai(["undo"], s.os);
  expect(await on(s, id)).toBeUndefined();
  expect((await readControls(s.home)).trusted).not.toContain(id);
});

test("a token does not apply to content that changed since the review", async () => {
  const s = sandbox();
  const r = await ai(["add", "--from", "a/b"], s.os, net);
  const moved = { net: { resolve: async () => "b".repeat(40), get: async () => gz } };
  const done = await ai(["add", "--from", "a/b", "--yes", "--review-token", r.data.review_token], s.os, moved);
  expect(done.error.code).toBe("review_stale");
});

test("a local folder is listed first and needs no token", async () => {
  const s = sandbox();
  skill(path.join(s.d, "pack"), "local-one");
  const r = await ai(["add", "--from", path.join(s.d, "pack")], s.os);
  expect(r.data.review.skills[0].name).toBe("local-one");
  expect(r.data.review_token).toBeUndefined();
  const done = await ai(["add", "--from", path.join(s.d, "pack"), "--yes"], s.os);
  expect(done.data.changed).toBe(true);
  expect((await ai(["add", "--from", path.join(s.d, "pack"), "--yes"], s.os)).data.changed).toBe(false);
  const rows = (await ai(["catalog"], s.os)).data.rows;
  expect(rows.find((x: any) => x.name === "local-one")).toMatchObject({ source: "yours", on: true });
});

test("a vetted item whose content no longer matches its pin fails with hash_mismatch", async () => {
  const s = sandbox();
  const dir = path.join(s.home, "registry", "items");
  fs.writeFileSync(path.join(dir, "zz.yaml"), Bun.YAML.stringify({ id: "zz/pinned", type: "skill", name: "pinned", summary: "p", trust: "vetted", tier: "dormant", activation: { skill: { path: "zz__pinned" } }, source: { repo: "a/b", commit: SHA, path: "skills/q", license: "MIT", sha256: "0".repeat(64) } }, null, 2));
  await ai(["add", "--off", "zz/pinned", "--yes"], s.os);
  const server = Bun.serve({ port: 0, fetch: () => new Response(gz) });
  try {
    const r = await ai(["add", "--on", "zz/pinned", "--yes"], { ...s.os, env: { ...s.os.env, LOADOUT_TARBALL_BASE: `http://127.0.0.1:${server.port}` } });
    expect(r.error.code).toBe("hash_mismatch");
    expect(await on(s, "zz/pinned")).toBe(false);
  } finally {
    server.stop(true);
  }
});

test("worker_model reaches the phase models: unset keeps the built-in ones", async () => {
  const s = sandbox();
  const models = async () => resolveModel("code", { model: "sonnet", effort: "medium" }, (await loadSettings(s.home)).settings).model;
  expect(await models()).toBe("sonnet");
  expect((await ai(["set", "worker_model", "session"], s.os)).data.changed).toBe(true);
  expect(await models()).toBe("session");
  await ai(["set", "worker_model", "haiku"], s.os);
  expect(await models()).toBe("haiku");
});

test("content already on disk but never trusted still needs a reviewed yes", async () => {
  const s = sandbox();
  const r = await ai(["add", "--from", "a/b"], s.os, net);
  await ai(["add", "--from", "a/b", "--yes", "--review-token", r.data.review_token], s.os, net);
  const id = "github/a/b/skills/q";
  await setTrust(s.home, id, false);
  const sneaky = await ai(["add", "--from", "a/b", "--off", "caveman", "--yes"], s.os, net);
  expect(sneaky.error.code).toBe("needs_input");
  expect((await readControls(s.home)).trusted).not.toContain(id);
});

test("plain undo takes the group with the newest change", async () => {
  const s = sandbox();
  await ai(["set", "stack", "a", "--group", "A"], s.os);
  await ai(["set", "scout_model", "opus", "--group", "B"], s.os);
  await ai(["set", "spend_cap", "5", "--group", "A"], s.os);
  expect((await ai(["undo"], s.os)).data.undone).toBe("A");
});

test("the cap can be ignored for this month, and undo puts it back", async () => {
  const s = sandbox();
  expect((await ai(["set", "ignore_spend_cap", "yes"], s.os)).data).toMatchObject({ changed: true });
  expect((await ai(["status"], s.os)).data.spend.ignored_this_month).toBe(true);
  expect((await ai(["set", "ignore_spend_cap", "yes"], s.os)).data.changed).toBe(false);
  await ai(["undo"], s.os);
  expect((await ai(["status"], s.os)).data.spend.ignored_this_month).toBe(false);
});
