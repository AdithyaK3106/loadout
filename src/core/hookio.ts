export function parseMaybeJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

export function blank(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

export function isAsyncLaunch(resp: unknown): boolean {
  const r = parseMaybeJson(resp) as { status?: unknown; isAsync?: unknown } | null;
  return !!r && typeof r === "object" && (r.status === "async_launched" || r.isAsync === true);
}

export const contextOut = (event: string, text: string) => ({
  hookSpecificOutput: { hookEventName: event, additionalContext: text },
});

export const denyOut = (reason: string) => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
});

export const blockOut = (reason: string) => ({ decision: "block", reason });
