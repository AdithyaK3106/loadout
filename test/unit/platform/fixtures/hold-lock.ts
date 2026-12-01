import { withLock } from "../../../../src/platform/locks";

const [file, holdMs] = [process.argv[2]!, process.argv[3]];

await withLock(file, "fixture", async () => {
  process.stdout.write("ready\n");
  await new Promise<void>((resolve) => {
    if (holdMs) setTimeout(resolve, Number(holdMs));
  });
});
process.exit(0);
