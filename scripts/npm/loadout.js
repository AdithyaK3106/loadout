#!/usr/bin/env node
"use strict";
// Starts the binary from the platform package npm picked (optionalDependencies with os and cpu).
const { spawnSync } = require("node:child_process");

const platform = `${process.platform}-${process.arch}`;
let bin;
try {
  bin = require.resolve(`getloadout-${platform}/bin/loadout${process.platform === "win32" ? ".exe" : ""}`);
} catch {
  console.error(`getloadout: no binary for ${platform}. If this system is listed in the package, reinstall without --omit=optional; otherwise use install.sh or install.ps1 from https://github.com/AdithyaK3106/loadout/releases`);
  process.exit(1);
}
const r = spawnSync(bin, process.argv.slice(2), { stdio: "inherit" });
if (r.error) {
  console.error(`getloadout: ${r.error.message}`);
  process.exit(1);
}
if (r.signal) process.kill(process.pid, r.signal);
process.exit(r.status ?? 1);
