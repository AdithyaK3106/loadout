import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AFTER, RULES, STEPS } from "../src/core/setup/steps";

const ROOT = join(import.meta.dir, "..");
export const SKILL = join(ROOT, "assets", "skills", "loadout-setup", "SKILL.md");
export const PAGE = join(ROOT, "docs", "SETUP-FOR-AI.md");
const MARK = "<!-- GENERATED from src/core/setup/steps.ts by scripts/gen-setup.ts (bun run embed). Do not edit. -->";

const body = () => [
  RULES,
  ...STEPS.map((s, i) => `### ${i + 1}. ${s.question}\n\n- Choices: ${s.options}\n- Default: ${s.default}\n- After the user accepts the summary:\n${s.calls.map((c) => `  - \`${c}\``).join("\n")}`),
  AFTER,
].join("\n\n");

export const renderSkill = () => `---\nname: loadout-setup\ndescription: Set up or change loadout (the add-on router) with the user. Use when asked to "set up loadout", change its settings, add-ons or spend cap.\n---\n${MARK}\n\n# Set up loadout\n\n${body()}\n`;

export const renderPage = () => `${MARK}\n\n# Setting up loadout (for AI assistants)\n\nPaste this page to your AI assistant and say "set up loadout". Loadout must be installed first (\`loadout install\`).\n\n${body()}\n`;

export async function regenerateSetup(): Promise<void> {
  for (const [file, text] of [[SKILL, renderSkill()], [PAGE, renderPage()]] as const) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}

if (import.meta.main) await regenerateSetup();
