// SIMPLIFY §5: every `loadout ai` call prints one JSON object. Exit 0 ok, 1 real failure, 2 bad usage.
export class AiError extends Error {
  constructor(readonly code: string, message: string, readonly hint: string, readonly exit: 1 | 2 = 1) {
    super(message);
  }
}
export const usage = (message: string, hint: string, code = "bad_usage") => new AiError(code, message, hint, 2);
export const needsInput = (input: string, hint: string) => usage(`missing input: ${input}`, hint, "needs_input");

export interface Spec { value?: string[]; list?: string[]; bool?: string[]; positional?: number }
export interface Args { value: Record<string, string>; list: Record<string, string[]>; bool: Set<string>; positional: string[] }

// A list flag takes every following non-flag word and may repeat.
export function parseArgs(argv: string[], spec: Spec, hint: string): Args {
  const a: Args = { value: {}, list: {}, bool: new Set(), positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i]!;
    if (!w.startsWith("--")) { // "-1" is a word
      a.positional.push(w);
      continue;
    }
    const k = w.slice(2);
    if (k === "json") continue; // implied
    const next = () => (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--") ? argv[++i]! : undefined);
    if (spec.bool?.includes(k)) a.bool.add(k);
    else if (spec.value?.includes(k)) {
      const v = next();
      if (v === undefined) throw needsInput(`a value after --${k}`, hint);
      a.value[k] = v;
    } else if (spec.list?.includes(k)) {
      const got: string[] = [];
      for (let v = next(); v !== undefined; v = next()) got.push(v);
      if (!got.length) throw needsInput(`a value after --${k}`, hint);
      (a.list[k] ??= []).push(...got);
    } else throw usage(`unknown flag ${w}`, hint);
  }
  if (a.positional.length > (spec.positional ?? 0)) throw usage(`unexpected word ${a.positional[spec.positional ?? 0]}`, hint);
  return a;
}
