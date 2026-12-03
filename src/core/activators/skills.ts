import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import { LINK_NAME, linkSkill, removeAgent, unlinkSkill } from "../../platform/links";
import { withLock } from "../../platform/locks";
import { assertId, libKey } from "../types";
import { type Os, realOs } from "../../platform/paths";

export interface ActCtx { home: string; claude: string; sessionId: string; pid: number }
export interface Ref { session_id: string; agent_id?: string; pid: number }
export interface Entry { id: string; kind?: "skill" | "agent"; target: string; method: "symlink" | "junction" | "copy"; sha?: string; refs: Ref[]; created_at: string }
export interface Links { schema_version: 1; links: Record<string, Entry> }

export function linkName(id: string): string {
  const n = "lo-" + id.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-");
  if (n.length <= 51) return n;
  return `${n.slice(0, 3 + 39)}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
}

export const libraryDir = (home: string, id: string) => join(home, "library", libKey(id));

export const agentsDir = (ctx: ActCtx) => join(ctx.claude, "agents");
const skillsDir = (ctx: ActCtx) => join(ctx.claude, "skills");
const linksFile = (ctx: ActCtx) => join(ctx.home, "state", "links.json");
// links.ts takes its library root from the Os env, so build one pointing at this ctx.
export const osFor = (ctx: ActCtx): Os => ({ ...realOs(), env: { ...process.env, LOADOUT_HOME: ctx.home, CLAUDE_CONFIG_DIR: ctx.claude } });
export const warn = (msg: string, e: unknown) => console.error(`loadout: ${msg}: ${e instanceof Error ? e.message : e}`);

export const ensureSkillsDir = (claude: string) => mkdir(join(claude, "skills"), { recursive: true }).then(() => {});

// Read-modify-write links.json under its lock.
export async function update(ctx: ActCtx, fn: (l: Links) => Promise<void> | void): Promise<void> {
  const file = linksFile(ctx);
  await mkdir(join(ctx.home, "state"), { recursive: true });
  await withLock(file, "links", async () => {
    const l = (await readJsonWithBak<Links>(file))?.value ?? { schema_version: 1, links: {} };
    await fn(l);
    await writeJsonAtomic(file, l);
  });
}

// Drop refs matching `drop`; links left without refs are unlinked and forgotten.
async function prune(ctx: ActCtx, drop: (r: Ref) => boolean, only: (e: Entry) => boolean = () => true): Promise<void> {
  await update(ctx, async (l) => {
    for (const [name, e] of Object.entries(l.links)) {
      if (!only(e)) continue;
      e.refs = e.refs.filter((r) => !drop(r));
      if (e.refs.length) continue;
      try {
        if (e.kind === "agent") await removeAgent(name, agentsDir(ctx), e.sha ?? "");
        else await unlinkSkill(name, skillsDir(ctx), osFor(ctx));
        delete l.links[name];
      } catch (err) {
        warn(`cannot unlink ${name}`, err); // keep the entry so a later gc retries
      }
    }
  });
}

// Drops every reference to these items (they are being deleted) and removes their links.
export const forgetItems = (ctx: ActCtx, ids: string[]) => prune(ctx, () => true, (e) => ids.includes(e.id));
export const releaseSession = (ctx: ActCtx) => prune(ctx, (r) => r.session_id === ctx.sessionId);
// Skills and agents a newer plan no longer needs (ARCH principle 4: only while a plan needs them).
export const releaseSkills = (ctx: ActCtx, ids: string[]) => prune(ctx, (r) => r.session_id === ctx.sessionId, (e) => ids.includes(e.id));
// Phase agents of one run go when the run ends (generated entries have the id run:<run>:<key>).
export const releaseRun = (ctx: ActCtx, run: string) => prune(ctx, (r) => r.session_id === ctx.sessionId, (e) => e.id.startsWith(`run:${run}:`));
export const gcLinks = (ctx: ActCtx, alive: (pid: number) => boolean) => prune(ctx, (r) => !alive(r.pid));

// `cards`: item ids whose verified card folder is linked instead of the full library copy (DOGFOOD #44).
export async function activateSkills(ids: string[], ctx: ActCtx, cards: Record<string, string> = {}): Promise<{ id: string; name: string; path: string }[]> {
  const out: { id: string; name: string; path: string }[] = [];
  try {
    await update(ctx, async (l) => {
      for (const id of ids) {
        const name = linkName(id);
        try {
          assertId(id);
          if (!LINK_NAME.test(name)) throw new Error(`invalid link name ${name}`);
          const e = l.links[name];
          if (e && e.id !== id) throw new Error(`name clash with ${e.id}`);
          const dst = join(skillsDir(ctx), name);
          const src = cards[id] ?? libraryDir(ctx.home, id);
          // L-2: the link was deleted outside loadout; make it again, keeping the refs.
          if (e && !(await lstat(dst).then(() => true, () => false))) await linkSkill(name, e.target, skillsDir(ctx), osFor(ctx));
          if (!e) {
            // L-1: a link left by a failed links.json write is adopted when it points at this skill.
            const mine = await Promise.all([realpath(dst), realpath(src)]).then(([a, b]) => a === b, () => false);
            const r = mine ? { method: (process.platform === "win32" ? "junction" : "symlink") as "junction" | "symlink" } : await linkSkill(name, src, skillsDir(ctx), osFor(ctx));
            l.links[name] = { id, kind: "skill", target: src, method: r.method, refs: [], created_at: new Date().toISOString() };
          }
          const refs = l.links[name]!.refs;
          if (!refs.some((r) => r.session_id === ctx.sessionId)) refs.push({ session_id: ctx.sessionId, pid: ctx.pid });
          out.push({ id, name, path: join(skillsDir(ctx), name, "SKILL.md") });
        } catch (e) {
          warn(`skip skill ${id}`, e);
        }
      }
    });
  } catch (e) {
    warn("activateSkills failed", e);
    return [];
  }
  return out;
}
