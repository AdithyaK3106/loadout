import { z } from "zod";

export interface Lexicon {
  taskVerbs: Set<string>;
  stopwords: Set<string>;
}

const Schema = z.object({ task_verbs: z.array(z.string()), stopwords: z.array(z.string()) });

export async function loadLexicon(file: string): Promise<Lexicon> {
  const y = Schema.parse(Bun.YAML.parse(await Bun.file(file).text()));
  return { taskVerbs: new Set(y.task_verbs), stopwords: new Set(y.stopwords) };
}
