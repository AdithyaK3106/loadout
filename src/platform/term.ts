import type { Os } from "./paths";

// codePage comes from the caller: Node has no API for the console code page
export function detectCharset(os: Pick<Os, "platform" | "env">, codePage?: number): "utf8" | "ascii" {
  if (os.platform === "win32") return codePage === 65001 || !!os.env.WT_SESSION ? "utf8" : "ascii";
  // POSIX precedence: the first non-empty of LC_ALL, LC_CTYPE, LANG is the locale in effect.
  return /utf-?8/i.test(os.env.LC_ALL || os.env.LC_CTYPE || os.env.LANG || "") ? "utf8" : "ascii";
}

// JSON.stringify escapes control chars, so hook stdout stays one pure JSON line.
export function writeHookOutput(
  value: unknown,
  write: (s: string) => void = (s) => {
    process.stdout.write(s);
  },
): void {
  // undefined (a fail-open path returning nothing) must still print valid JSON, never the text "undefined".
  write(`${JSON.stringify(value) ?? "{}"}\n`);
}
