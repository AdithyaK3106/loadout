import { gc, sessionEnd, sessionStartOut } from "../core/hooks/session";
import { statusline } from "../core/statusline";
import { configCmd, secretsCmd } from "./config";
import { controlsCmd } from "./controls";
import { pluginsCmd } from "./plugins";
import { statsCmd } from "./stats";
import { cardsCmd } from "./cards";
import { supportBundleCmd } from "./support";
import { selfUpdateCmd } from "./update";
import { installCmd, libraryCmd, registryCmd } from "./registry";
import { addCmd } from "./add";

// The release build bakes the tag in (scripts/release-build.ts); a dev run says so.
export const VERSION = process.env.LOADOUT_BUILD_VERSION ?? "0.2.1-dev";
const USAGE = "usage: loadout install | uninstall | add | doctor | gc | off | on | pin | unpin | trust | untrust | config | secrets | plugins | cards | stats | support-bundle [--out <file>] | self-update | gateway | registry <build|validate|list> | library <sync|verify|export|import> | version\n";

export async function main(argv: string[]): Promise<number> {
  switch (argv[0]) {
    case "gateway":
      // Loaded only here: statusline and hooks are short-lived and must not pay for the MCP SDK.
      await (await import("../gateway/server")).startGateway();
      return 0;
    case "registry":
      return registryCmd(argv.slice(1));
    case "library":
      return libraryCmd(argv.slice(1));
    case "install":
    case "uninstall":
    case "doctor":
      return installCmd(argv[0], argv.slice(1));
    case "self-update":
      return selfUpdateCmd(argv.slice(1), VERSION);
    case "support-bundle":
      return supportBundleCmd(argv.slice(1), VERSION);
    case "stats":
      return statsCmd(argv.slice(1));
    case "add":
      return addCmd(argv.slice(1));
    case "plugins":
      return pluginsCmd(argv.slice(1));
    case "cards":
      return cardsCmd(argv.slice(1));
    case "config":
      return configCmd(argv.slice(1));
    case "secrets":
      return secretsCmd(argv.slice(1));
    case "off":
    case "on":
    case "pin":
    case "unpin":
    case "trust":
    case "untrust":
      return controlsCmd(argv[0], argv.slice(1));
    case "statusline":
      process.stdout.write(`${await statusline(argv.slice(1), await Bun.stdin.text().catch(() => ""))}\n`);
      return 0;
    case "hook": {
      // Command hooks must always print valid JSON and exit 0 (fail open).
      const stdin = await Bun.stdin.text().catch(() => "");
      const out = argv[1] === "session-start" ? await sessionStartOut(stdin) : argv[1] === "session-end" ? await sessionEnd(stdin) : "{}";
      process.stdout.write(`${out}\n`);
      return 0;
    }
    case "gc": {
      const rest = argv.slice(1);
      if (rest.some((a) => a !== "--dry-run")) {
        process.stderr.write("usage: loadout gc [--dry-run]\n");
        return 2;
      }
      const lines = await gc({ dryRun: rest.includes("--dry-run") });
      process.stdout.write(lines.length ? `${lines.join("\n")}\n` : "nothing to clean\n");
      return 0;
    }
    case "version":
      process.stdout.write(`loadout ${VERSION}\n`);
      return 0;
    default:
      process.stderr.write(USAGE);
      return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
