import { expect, test } from "bun:test";
import path from "node:path";
import { loadLexicon } from "../../../src/core/lexicon";
import { tmpDir } from "../../helpers/tmp";

test("lexicon loads verbs and stopwords", async () => {
  const l = await loadLexicon(path.resolve(import.meta.dir, "../../../registry/lexicon.yaml"));
  expect(l.taskVerbs.has("fix")).toBe(true);
  expect(l.stopwords.has("the")).toBe(true);
});

test("a lexicon that is not the expected shape is rejected, not half loaded", async () => {
  const f = path.join(tmpDir("lex-"), "lexicon.yaml");
  await Bun.write(f, "task_verbs: [fix]\n");
  await expect(loadLexicon(f)).rejects.toThrow();
  await Bun.write(f, "task_verbs: [fix, fix]\nstopwords: [a]\n");
  const l = await loadLexicon(f);
  expect([l.taskVerbs.size, l.stopwords.size]).toEqual([1, 1]);
});
