// npm owns the files of an npm install, and the npx cache is temporary: hooks must not point there.
export function npmGuard(cmd: "install" | "self-update", exe: string): string | undefined {
  const parts = exe.split(/[\\/]/);
  if (cmd === "install" && parts.some((p) => p === "_npx" || p === "dlx" || p.startsWith("bunx-"))) return "this loadout runs from a temporary npx, dlx or bunx folder: run npm install -g getloadout, then loadout install";
  if (cmd === "self-update" && parts.includes("node_modules")) return "npm installed this loadout: update with npm install -g getloadout@latest, then loadout install";
  return undefined;
}
