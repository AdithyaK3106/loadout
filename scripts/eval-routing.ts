import { loadLexicon } from "../src/core/lexicon";
import { evalOffline, CasesSchema } from "../src/core/eval/routing";
import { loadRegistry } from "../src/core/registry/load";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

const cases = CasesSchema.parse(await Bun.file(join(root, "evals", "routing.json")).json()).cases;
const reg = await loadRegistry(join(root, "registry", "items"));
const rep = evalOffline(cases, reg, await loadLexicon(join(root, "registry", "lexicon.yaml")));
const f = (n: number) => n.toFixed(2);
console.log(`cases: ${cases.length} (${cases.filter((c) => c.route).length} routed, ${cases.filter((c) => !c.route).length} to skip)`);
console.log(`smart skip accuracy: ${f(rep.skipAccuracy)}${rep.skipWrong.length ? "\n  " + rep.skipWrong.join("\n  ") : ""}`);
console.log(`keyword fallback: precision ${f(rep.fallback.precision)}, recall ${f(rep.fallback.recall)} (tp ${rep.fallback.tp}, fp ${rep.fallback.fp}, fn ${rep.fallback.fn})`);
if (process.argv.includes("--misses")) for (const m of rep.fallbackMisses) console.log(`  miss: ${m.prompt.slice(0, 70)} | want ${m.expect.join(",") || "-"} | got ${m.picked.join(",") || "-"}`);
