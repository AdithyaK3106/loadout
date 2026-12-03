import { basename } from "node:path";
import { rollback, selfUpdate, type UpdateOpts } from "../update";
import { type Os, resolvePaths } from "../../platform/paths";
import { npmGuard } from "../install/npm";
import { AiError, needsInput } from "./envelope";
import { createToken, takeToken } from "./tokens";
import { recordRun } from "./write";

export function usable(opts: (() => UpdateOpts) | undefined, exe = process.execPath): UpdateOpts {
  if (opts) return opts();
  if (/^bun(\.exe)?$/i.test(basename(exe))) throw new AiError("source_run", "updating works on an installed binary, not on a run from source", "install a release to use it");
  const npm = npmGuard("self-update", exe);
  if (npm) throw new AiError("npm_install", npm, "update it with npm");
  throw new AiError("failed", "no update source is configured", "reinstall loadout");
}

export async function update(os: Os, o: UpdateOpts, yes: boolean, token?: string) {
  const { home } = resolvePaths(os);
  if (yes && !token) throw needsInput("--plan-token", "call loadout ai update without --yes, tell the user, then pass its plan_token");
  const check = await selfUpdate({ ...o, check: true });
  const latest = check.version;
  const available = check.status === "available";
  const changes = available ? [`the loadout binary goes from ${o.current} to ${latest}`, `hooks, agents and slash commands are rewritten for ${latest}`] : [];
  if (!yes) return { changed: false, current: o.current, latest, changes, ...(available ? { plan_token: await createToken(home, "update", [o.current, latest]) } : {}) };
  const t = await takeToken(home, "update", token!, [o.current, latest]);
  if (t === "changed" || t === "expired") throw new AiError("plan_stale", "the release changed or the token expired since the plan", "call loadout ai update again and ask the user again");
  if (t !== "ok") throw new AiError("bad_token", "unknown or already used plan token", "call loadout ai update for a new one");
  if (!available) return { changed: false, current: o.current, latest };
  // Exactly the version the user approved, even if another was published since.
  const r = await selfUpdate({ ...o, version: latest });
  const history_id = await recordRun(home, { update: { from: o.current, to: r.version } });
  return { changed: true, current: r.version, latest, history_id, notes: ["Restart Claude Code sessions to pick it up."] };
}

export const undoUpdate = async (o: UpdateOpts) => void (await rollback(o));
