import { join } from "node:path";
import { placeAgent } from "../../platform/links";
import { assertId, libKey } from "../types";
import { type ActCtx, agentsDir, linkName, osFor, update, warn } from "./skills";

// An agent item is one file in the library: library/<id with __>.md
export const agentLibraryFile = (home: string, id: string) => join(home, "library", `${libKey(id)}.md`);

export async function activateAgents(ids: string[], ctx: ActCtx): Promise<{ id: string; name: string; path: string }[]> {
  const out: { id: string; name: string; path: string }[] = [];
  try {
    await update(ctx, async (l) => {
      for (const id of ids) {
        const name = linkName(id);
        try {
          assertId(id);
          const e = l.links[name];
          if (e && e.id !== id) throw new Error(`name clash with ${e.id}`);
          // placeAgent also covers L-1 (identical orphan adopted) and L-2 (deleted file placed again).
          const r = await placeAgent(name, agentLibraryFile(ctx.home, id), agentsDir(ctx), osFor(ctx));
          const entry = (l.links[name] ??= { id, kind: "agent", target: agentLibraryFile(ctx.home, id), method: "copy", sha: r.sha, refs: [], created_at: new Date().toISOString() });
          entry.sha = r.sha; // the file now on disk is what release must compare against
          if (!entry.refs.some((x) => x.session_id === ctx.sessionId)) entry.refs.push({ session_id: ctx.sessionId, pid: ctx.pid });
          out.push({ id, name, path: r.path });
        } catch (e) {
          warn(`skip agent ${id}`, e);
        }
      }
    });
  } catch (e) {
    warn("activateAgents failed", e);
    return [];
  }
  return out;
}
