import { expect, test } from "bun:test";
import path from "node:path";
import { loadLexicon } from "../../../src/core/lexicon";

test("lexicon loads verbs and stopwords", async () => {
  const l = await loadLexicon(path.resolve(import.meta.dir, "../../../registry/lexicon.yaml"));
  expect(l.taskVerbs.has("fix")).toBe(true);
  expect(l.stopwords.has("the")).toBe(true);
});
