import { runHook } from "./hook";
import { runMcp } from "./mcp";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const dir = flag("--dir");
const toolsArg = flag("--tools");
const tools = toolsArg === undefined ? 0 : /^\d+$/.test(toolsArg) ? Number(toolsArg) : NaN;
const envArg = flag("--env-allow");
const envAllow = envArg === undefined ? undefined : envArg.split(",").filter(Boolean);

if (argv[0] === "mcp" && dir && !Number.isNaN(tools)) {
  await runMcp(dir, { tools, envAllow });
} else if (argv[0] === "hook" && argv[1] && !argv[1].startsWith("--") && dir) {
  await runHook(argv[1], dir, { envAllow });
} else {
  // exit 1, not 2: Claude Code treats hook exit 2 as a blocking error
  process.stderr.write("usage: probe mcp --dir <dir> [--tools <n>] [--env-allow <csv>] | probe hook <Event> --dir <dir> [--env-allow <csv>]\n");
  process.exit(1);
}
