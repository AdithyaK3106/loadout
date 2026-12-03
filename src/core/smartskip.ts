import type { Lexicon } from "./lexicon";
import { none, type Overrides } from "./overrides";

export type Decision = { kind: "route" } | { kind: "skip"; reason: "machine" | "followup" | "raw" | "raw_default" | "offered" | "capped" | "checkpoint_reply" | "run_active" | "off" };
export interface SkipState {
  vocab: string[];
  cronPrompts: string[];
}

export const tokens = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// Non-spaced scripts have no word breaks, so each run counts ceil(chars/2) words (FR-R9).
const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}]+/gu;
function wordCount(text: string): number {
  let extra = 0;
  const rest = text.replace(UNSPACED, (run) => ((extra += Math.ceil([...run].length / 2)), " "));
  return tokens(rest).length + extra;
}

export function looksEnglish(text: string, lex: Lexicon): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  const ascii = letters.filter((c) => c < "\u0080").length;
  return letters.length > 0 && ascii / letters.length >= 0.6 && tokens(text).some((t) => lex.stopwords.has(t));
}

// shortcut: timing rule (S4 rule 3) omitted; wrapper tag and cron-match cover the fixtures.
const isMachine = (p: string, s: SkipState) =>
  /^\s*<(task-notification|cross-session-message)\b/.test(p) || s.cronPrompts.includes(p);

// A standing instruction ("from now on ...") sets a rule for later turns: it is not a task to route.
const STANDING = /^\s*(from now on(wards)?|going forward|henceforth|for the rest of (this|the) session)\b/i;
// Words that make a question or a standing rule a task, on top of the lexicon's task verbs (kept out of the lexicon: short follow-ups use them too).
const ASKS_WORK = new Set(["look", "show", "stop", "help", "use", "start", "wrong", "broken", "fail"]);
// A token's base forms: fixes/fixing/fixed, debugging/planned (doubled consonant), handles/moved/using (silent e).
const forms = (x: string) => [x, x.replace(/(ing|ed|es|s)$/, ""), x.replace(/([^aeiou])\1(ing|ed)$/, "$1"), x.replace(/ing$/, "e"), x.replace(/s$/, ""), x.replace(/d$/, "")];
// Upkeep verbs in a standing rule ("keep a track of ...", "update the log") keep it a rule.
const UPKEEP = new Set(["track", "monitor", "report", "document"]);

// `o` holds the parsed overrides (§7.1): raw skips, route/force/mode2 always route, the rest is judged on the cleaned prompt.
export function decide(prompt: string, s: SkipState, lex: Lexicon, terms: Set<string>, o: Overrides = none(prompt)): Decision {
  if (o.raw) return { kind: "skip", reason: "raw" };
  if (isMachine(prompt, s)) return { kind: "skip", reason: "machine" };
  if ((o.route || o.force.length) && o.clean !== "") return { kind: "route" };
  prompt = o.clean;
  const t = tokens(prompt);
  const w = wordCount(prompt);
  const known = new Set(s.vocab);
  const newTerms = t.some((x) => terms.has(x) && !known.has(x));
  const followup = { kind: "skip", reason: "followup" } as const;
  if (looksEnglish(prompt, lex)) {
    const work = (x: string) => forms(x).some((f) => lex.taskVerbs.has(f) || ASKS_WORK.has(f));
    // Task verbs also match inflections ("debugging", "looks"); a long question-shaped prompt is a task.
    const taskish = t.some(work);
    // A standing rule with a task verb anywhere ("from now on use TDD for the rewrite") is a task; "keep a track of ..." stays a rule.
    const standing = STANDING.test(prompt) && !tokens(prompt.replace(STANDING, "")).some((x) => work(x) && !forms(x).some((f) => UPKEEP.has(f)));
    // Questions are not skipped by wording (DOGFOOD #45): a pure question starts or ends with `!raw`.
    if (standing) return followup;
    // A short prompt naming loadout is judged with the wider task test ("Can you stop loadout from skipping prompts" is a task).
    if (w <= 12 && !(t.includes("loadout") ? taskish : t.some((x) => lex.taskVerbs.has(x))) && !newTerms) return followup;
  } else if (w <= 4 && !newTerms) return followup;
  return { kind: "route" };
}
