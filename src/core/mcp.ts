import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { RegistryItem } from "./types";

// activation.mcp of a registry item (ARCH §9.3). `proxy` delivery is served, over stdio or streamable HTTP (no OAuth).
// A URL carries secrets in its headers, so it is HTTPS, or HTTP to this machine, and never holds a login of its own.
const safeUrl = (u: string) => {
  try {
    const x = new URL(u);
    return !x.username && !x.password && (x.protocol === "https:" || (x.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(x.hostname)));
  } catch {
    return false;
  }
};
const Spec = z.object({
  delivery: z.enum(["proxy", "native", "proxy_only"]).default("proxy"),
  transport: z.enum(["stdio", "http"]).default("stdio"),
  command: z.string().min(1).optional(),
  url: z.string().refine(safeUrl).optional(),
  // "${NAME}" in a value is replaced by the secret NAME, which must also be listed in `secrets`.
  headers: z.record(z.string(), z.string()).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  secrets: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)).default([]),
  risk: z.enum(["read", "write"]).default("read"),
  // Run once per project before the first start, unless `unless` (a path in the project) exists: Serena's symbol index (DOGFOOD #64).
  prepare: z.object({ args: z.array(z.string()).min(1), unless: z.string().min(1) }).optional(),
});
export type McpActivation = z.infer<typeof Spec>;

export function mcpOf(item: RegistryItem | undefined): McpActivation | undefined {
  if (!item || item.type !== "mcp") return undefined;
  const r = Spec.safeParse((item.activation as { mcp?: unknown }).mcp ?? {});
  return r.success ? r.data : undefined;
}

// Can this gateway serve the item through the proxy right now?
export const proxyable = (m: McpActivation | undefined): m is McpActivation =>
  !!m && !!(m.transport === "stdio" ? m.command : m.url) && (m.delivery === "proxy" || m.delivery === "proxy_only");

// Only the item's declared secrets are filled in; anything else stays as written.
export const httpHeaders = (headers: Record<string, string>, secrets: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (all, n: string) => (Object.hasOwn(secrets, n) ? secrets[n]! : all))]));

// DOGFOOD #64: per-project values in args, env and prepare. ${project_data} is a folder of loadout's own for this project,
// so a server's data (Memory's notes) stays apart per project and out of the user's repo.
export const projectData = (home: string, dir: string) => join(home, "projects", createHash("sha256").update(dir).digest("hex").slice(0, 16));
// Serena's language-server id for the detected stack; plain JavaScript uses the TypeScript server.
const LSP = ["typescript", "python", "go", "rust", "java"];
export const lspOf = (stack: string[]) => LSP.find((l) => stack.includes(l)) ?? (stack.includes("node") ? "typescript" : undefined);
export type McpVars = { project_dir: string; project_data: string; lsp?: string };
const sub = (v: string, x: McpVars) => v.replace(/\$\{(project_dir|project_data|lsp)\}/g, (_, k: keyof McpVars) => x[k] ?? "");
const unresolved = (v: string, x: McpVars) => /\$\{lsp\}/.test(v) && !x.lsp;
// A prepare step that needs a value loadout does not know (no language detected) is skipped: the server then infers it itself.
export function expandMcp<M extends McpActivation>(m: M, x: McpVars): M {
  const prepare = m.prepare && ![...m.prepare.args, m.prepare.unless].some((a) => unresolved(a, x)) ? { args: m.prepare.args.map((a) => sub(a, x)), unless: sub(m.prepare.unless, x) } : undefined;
  return { ...m, args: m.args.map((a) => sub(a, x)), env: Object.fromEntries(Object.entries(m.env).map(([k, v]) => [k, sub(v, x)])), prepare };
}
