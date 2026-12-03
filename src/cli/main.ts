import { gc, sessionEnd, sessionStartOut } from "../core/hooks/session";
import { statusline } from "../core/statusline";
import { secretsCmd } from "./secrets";
import { controlsCmd } from "./controls";
import { pluginsCmd } from "./plugins";
import { statsCmd } from "./stats";
import { cardsCmd } from "./cards";
import { supportBundleCmd } from "./support";
import { installCmd, libraryCmd, registryCmd } from "./registry";
import { devStatusCmd, statusCmd } from "./status";
import { VERSION } from "./version";

export { VERSION };
// SIMPLIFY §4: people see three commands. Everything else here is plumbing, dev-only, or the AI's one entry point.
const HELP = `usage:
  loadout install     add loadout to Claude Code (asks no questions)
  loadout uninstall   remove it
  loadout             what is on, and whether anything is broken
Everything else: ask your AI, or see docs/DEVELOPER.md.
`;

async function statuslineCmd(args: string[]): Promise<number> {
  if (args.includes("antigravity")) {
    process.stdout.write(`${await (await import("../core/agy/status")).agyStatusline(await Bun.stdin.text().catch(() => ""))}\n`);
    return 0;
  }
  process.stdout.write(`${await statusline(args, await Bun.stdin.text().catch(() => ""))}\n`);
  return 0;
}

async function hookCmd(args: string[]): Promise<number> {
  // Command hooks must always print valid JSON and exit 0 (fail open).
  const stdin = await Bun.stdin.text().catch(() => "");
  if (args[0] === "agy") {
    // Loaded only here: other hooks must not pay for the routing code.
    const agy = await import("../core/agy/hook");
    let input: Record<string, unknown> = {};
    try {
      input = JSON.parse(stdin) as Record<string, unknown>;
    } catch {}
    process.stdout.write(`${JSON.stringify(args[1] === "pre-tool" ? await agy.preToolUse(input) : await agy.preInvocation(input))}\n`);
    return 0;
  }
  const out = args[0] === "session-start" ? await sessionStartOut(stdin, undefined, VERSION) : args[0] === "session-end" ? await sessionEnd(stdin) : "{}";
  process.stdout.write(`${out}\n`);
  return 0;
}

async function gcCmd(args: string[]): Promise<number> {
  const rest = args;
  if (rest.some((a) => a !== "--dry-run")) {
    process.stderr.write("usage: loadout gc [--dry-run]\n");
    return 2;
  }
  const lines = await gc({ dryRun: rest.includes("--dry-run") });
  process.stdout.write(lines.length ? `${lines.join("\n")}\n` : "nothing to clean\n");
  return 0;
}

export const COMMANDS: Record<string, (args: string[]) => Promise<number> | number> = {
  "": () => statusCmd(),
  install: (a) => installCmd("install", a),
  uninstall: (a) => installCmd("uninstall", a),
  ai: async (a) => (await import("./ai")).aiCmd(a),
  gateway: async (a) => {
    // Loaded only here: statusline and hooks are short-lived and must not pay for the MCP SDK.
    if (a.includes("antigravity")) await (await import("../gateway/agy")).startAgyGateway(undefined, VERSION);
    else await (await import("../gateway/server")).startGateway(undefined, VERSION);
    return 0;
  },
  gc: gcCmd,
  on: (a) => controlsCmd("on", a),
  off: (a) => controlsCmd("off", a),
  version: () => (process.stdout.write(`loadout ${VERSION}\n`), 0),
  hook: hookCmd,
  statusline: statuslineCmd,
  stats: (a) => statsCmd(a),
  "support-bundle": (a) => supportBundleCmd(a, VERSION),
  cards: (a) => cardsCmd(a),
  registry: (a) => registryCmd(a),
  library: (a) => libraryCmd(a),
  plugins: (a) => pluginsCmd(a),
  doctor: (a) => installCmd("doctor", a),
  secrets: (a) => secretsCmd(a),
  status: (a) => devStatusCmd(a),
};

export async function main(argv: string[]): Promise<number> {
  const [name = "", ...args] = argv;
  if (name === "--help" || name === "-h" || name === "help") return process.stdout.write(HELP), 0;
  if (!Object.hasOwn(COMMANDS, name)) return process.stderr.write(`unknown command: ${name.slice(0, 40)}\n${HELP}`), 2;
  return COMMANDS[name]!(args);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
