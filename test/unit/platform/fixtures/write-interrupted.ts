import { writeFile } from "node:fs/promises";
import { fsxDeps, writeJsonAtomic } from "../../../../src/platform/fsx";

// Simulates a crash at the rename step: the process dies before the tmp file replaces the target.
await writeJsonAtomic(process.argv[2]!, { v: 2 }, {
  ...fsxDeps,
  rename: async () => {
    await writeFile(`${process.argv[2]}.reached`, "1"); // proves the parent that rename was reached (Windows has no signalCode)
    process.kill(process.pid, "SIGKILL");
  },
});
