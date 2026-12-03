import { type Os, realOs, resolvePaths } from "../../platform/paths";
import { readAgyState } from "./state";

// What `agy` shows next to its own status line (stacked): the add-ons of the last /load in this project. Never throws.
export async function agyStatusline(stdin: string, os: Os = realOs(), now = Date.now()): Promise<string> {
  try {
    const i = JSON.parse(stdin || "{}") as { workspace?: { project_dir?: unknown; current_dir?: unknown }; cwd?: unknown };
    const project = [i.workspace?.project_dir, i.workspace?.current_dir, i.cwd].find((p): p is string => typeof p === "string") ?? os.cwd;
    const s = await readAgyState(resolvePaths(os).home, project);
    if (!s?.applied?.length || s.at === undefined) return "lo idle";
    const mins = Math.max(0, Math.floor((now - s.at) / 60_000));
    const ago = mins < 60 ? `${mins}m` : `${Math.round(mins / 60)}h`;
    return `lo ${s.applied.slice(0, 3).map((id) => id.split("/").pop()).join(" · ")}${s.applied.length > 3 ? ` +${s.applied.length - 3}` : ""} · ${ago} ago`;
  } catch {
    return "lo ?";
  }
}
