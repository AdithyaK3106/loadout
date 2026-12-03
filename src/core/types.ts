import { z } from "zod";

export const PHASE_KINDS = ["task", "architecture", "code", "tests", "bughunt", "fix", "report", "research", "mechanical"] as const;
export const RISKS = ["auth", "payments", "migration", "deletion", "security", "data-loss"] as const;

export type PhaseKind = (typeof PHASE_KINDS)[number];

// The one id rule (schema, `loadout ai add`, both activators): charset [A-Za-z0-9._/-], no empty, `.` or `..` segment.
export const validId = (id: string) => /^[A-Za-z0-9._/-]+$/.test(id) && id.split("/").every((x) => x && x !== "." && x !== "..");
export function assertId(id: string): void {
  if (!validId(id)) throw new Error(`invalid id ${id}`);
}
// Folder name of an id in the library. Ids with no `_` next to `_` or `/` (and none at the ends) keep `/` -> `__`. Any other id is written as `_` + id with `_` -> `_u` and `/` -> `_s`: it starts with `_`, which the first form never does, so no two ids share a folder.
export const libKey = (id: string) => (/__|_\/|\/_|^_|_$/.test(id) ? "_" + id.replaceAll("_", "_u").replaceAll("/", "_s") : id.replaceAll("/", "__"));
// Pre-fix folder name of every id; `migrateLibraryKeys` (library/migrate.ts) moves old copies to `libKey`.
export const legacyLibKey = (id: string) => id.replaceAll("/", "__");

const list = z.array(z.string()).default([]);

export const RegistryItemSchema = z.object({
  id: z.string().refine(validId, "an id uses letters, digits, . _ - and /, with no empty, . or .. segment"),
  type: z.enum(["skill", "agent", "mcp", "mode", "piece", "template", "app"]),
  name: z.string().min(1),
  summary: z.string().max(120),
  aliases: list,
  tags: list,
  stacks: list,
  phases: list,
  triggers: list,
  trust: z.enum(["official", "vetted", "community"]),
  tier: z.enum(["active", "dormant"]),
  platforms: z.array(z.string()).default(["linux", "darwin", "win32"]),
  activation: z.record(z.string(), z.unknown()),
  requires: z
    .object({ binaries: z.array(z.string().regex(/^[A-Za-z0-9._-]+$/)).default([]), secrets: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)).default([]), git_repo: z.boolean().optional(), test_runner: z.boolean().optional() })
    .optional(),
  source: z
    .object({
      repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).refine((r) => r.split("/").every((x) => x !== "." && x !== ".."), "unsafe repo"),
      commit: z.string().regex(/^[0-9a-f]{40}$/),
      path: z.string().min(1).refine((p) => !p.startsWith("/") && !p.includes("\\") && p.split("/").every((x) => x !== "" && x !== "." && x !== ".."), "unsafe path"),
      license: z.string().min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .optional(),
});
export type RegistryItem = z.infer<typeof RegistryItemSchema>;

export type IndexEntry = [string, "s" | "a" | "m" | "o" | "p" | "t" | "x", string, string, string, string];

const words = (max: number) => z.string().refine((s) => s.trim().split(/\s+/).filter(Boolean).length <= max, `max ${max} words`);

export const IntentPlanSchema = z.object({
  tier: z.enum(["small", "medium", "big"]),
  phases: z.array(
    z.object({
      // a plain word: it names the brief file and appears in the launch description. A refine, so the schema sent to claude is unchanged.
      key: z.string().refine((k) => /^[\w-]{1,32}$/.test(k), "a phase key is 1-32 letters, digits, - or _"),
      kind: z.enum(PHASE_KINDS),
      goal: words(20),
      size: z.enum(["S", "M", "L"]),
      items: z.array(z.string()),
      depends_on: z.array(z.string()),
    }),
  ),
  modes: z.record(z.string(), z.enum(["on", "off"])).optional(),
  risk: z.array(z.enum(RISKS)),
  framework_suggestion: z.string().nullable().optional(),
  apps: z.array(z.string()).optional(),
  reasons: z.record(z.string(), words(12)),
  confidence: z.number().min(0).max(1),
});
export type IntentPlan = z.infer<typeof IntentPlanSchema>;

export interface Registry {
  items: Map<string, RegistryItem>;
  index: IndexEntry[];
  terms: Set<string>;
  warnings: string[];
  userWarnings: string[]; // problems in items the user added; they never block an install or a build
}
