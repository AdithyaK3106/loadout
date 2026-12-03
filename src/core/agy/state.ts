import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import { withLock } from "../../platform/locks";
import { projectKey } from "./paths";

// Per project, not per conversation: Antigravity's MCP servers are told the workspace but not the conversation.
export interface AgyState { conversation?: string; applied?: string[]; mcp?: string[]; readOnly?: Record<string, string[]>; at?: number; asked?: Record<string, number> }

export const agyStateFile = (home: string, project: string) => join(home, "state", "agy", `${projectKey(project)}.json`);

export const readAgyState = async (home: string, project: string) => (await readJsonWithBak<AgyState>(agyStateFile(home, project)).catch(() => undefined))?.value;

export async function writeAgyState(home: string, project: string, patch: AgyState | ((s: AgyState) => AgyState)): Promise<void> {
  const file = agyStateFile(home, project);
  await mkdir(dirname(file), { recursive: true });
  await withLock(file, "agy", async () => {
    const s = (await readAgyState(home, project)) ?? {};
    await writeJsonAtomic(file, { ...s, ...(typeof patch === "function" ? patch(s) : patch) });
  });
}

// The hook marks each call it puts to the user, and the gateway runs a write only against such a mark: a broken or
// out-of-date hook cannot let one through. A refused call never reaches the gateway.
const ASK_TTL = 10 * 60_000;
const mark = (server: string, tool: string) => `${server} ${tool}`;
export const markAsked = (home: string, project: string, server: string, tool: string) =>
  writeAgyState(home, project, (s) => ({ asked: { ...Object.fromEntries(Object.entries(s.asked ?? {}).filter(([, at]) => Date.now() - at < ASK_TTL)), [mark(server, tool)]: Date.now() } }));
export async function takeAsked(home: string, project: string, server: string, tool: string): Promise<boolean> {
  let had = false;
  await writeAgyState(home, project, (s) => {
    const { [mark(server, tool)]: at, ...rest } = s.asked ?? {};
    had = at !== undefined && Date.now() - at < ASK_TTL;
    return { asked: rest };
  });
  return had;
}
