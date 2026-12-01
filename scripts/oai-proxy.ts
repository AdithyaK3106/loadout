// A small translator so Claude Code (Anthropic Messages API) can talk to an OpenAI-style service such as FreeLLMAPI.
//   UPSTREAM_BASE=http://127.0.0.1:31415/v1 UPSTREAM_KEY=... PROXY_MODELS='{"default":"big-model","haiku":"small-model"}' bun scripts/oai-proxy.ts [port]
// Then run Claude Code with ANTHROPIC_BASE_URL=http://127.0.0.1:<port> and ANTHROPIC_AUTH_TOKEN=anything.
// The upstream call is never streamed: the whole answer is converted and sent to Claude Code as one burst of events. The key
// is only read from the environment and is never logged. For tests and benchmarks, not for daily use.

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v : "");

export interface Config { base: string; key: string; models: { default: string; [alias: string]: string }; maxTokens: number; retries?: number; sleep?: (ms: number) => Promise<void>; log?: (line: string) => void }

// Claude Code asks for different models (the main one, a small one for side jobs); each is mapped by a word it contains.
export function pickModel(asked: string, m: Config["models"]): string {
  const a = asked.toLowerCase();
  for (const k of Object.keys(m)) if (k !== "default" && a.includes(k)) return m[k]!;
  return m.default;
}

function blocksToText(c: unknown): string {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.map((b) => (isObj(b) && b.type === "text" ? text(b.text) : isObj(b) && b.type === "image" ? "[image omitted]" : isObj(b) && b.type === "document" ? "[document omitted]" : "")).filter(Boolean).join("\n");
}

export function toOpenAI(req: Json, cfg: Config): Json {
  const messages: Json[] = [];
  const sys = Array.isArray(req.system) ? blocksToText(req.system) : text(req.system);
  if (sys) messages.push({ role: "system", content: sys });
  for (const m of Array.isArray(req.messages) ? req.messages : []) {
    if (!isObj(m)) continue;
    const content = m.content;
    if (m.role === "assistant") {
      const calls: Json[] = [];
      if (Array.isArray(content)) for (const b of content) if (isObj(b) && b.type === "tool_use") calls.push({ id: text(b.id), type: "function", function: { name: text(b.name), arguments: JSON.stringify(b.input ?? {}) } });
      const t = blocksToText(content);
      messages.push({ role: "assistant", content: t || (calls.length ? null : ""), ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      // Tool results become their own messages; the rest of the user turn stays one message.
      const rest: unknown[] = [];
      if (Array.isArray(content)) {
        for (const b of content) {
          if (isObj(b) && b.type === "tool_result") messages.push({ role: "tool", tool_call_id: text(b.tool_use_id), content: blocksToText(b.content) || (b.is_error ? "error" : "") });
          else rest.push(b);
        }
      } else rest.push(content);
      const t = blocksToText(rest.length === 1 && typeof rest[0] === "string" ? rest[0] : rest);
      if (t) messages.push({ role: "user", content: t });
    }
  }
  const tools = (Array.isArray(req.tools) ? req.tools : []).filter(isObj).map((t) => ({ type: "function", function: { name: text(t.name), description: text(t.description).slice(0, 1500), parameters: isObj(t.input_schema) ? t.input_schema : { type: "object", properties: {} } } }));
  const tc = req.tool_choice;
  const out: Json = { model: pickModel(text(req.model), cfg.models), messages, max_tokens: Math.min(Number(req.max_tokens) || cfg.maxTokens, cfg.maxTokens), stream: false };
  if (typeof req.temperature === "number") out.temperature = req.temperature;
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length) out.stop = req.stop_sequences.slice(0, 4);
  if (tools.length) {
    out.tools = tools;
    out.tool_choice = isObj(tc) && tc.type === "any" ? "required" : isObj(tc) && tc.type === "tool" ? { type: "function", function: { name: text(tc.name) } } : isObj(tc) && tc.type === "none" ? "none" : "auto";
  }
  return out;
}

export interface Message { id: string; type: "message"; role: "assistant"; model: string; content: Json[]; stop_reason: string; stop_sequence: null; usage: { input_tokens: number; output_tokens: number } }

export function fromOpenAI(res: Json, asked: string): Message {
  const choice = isObj((res.choices as unknown[] | undefined)?.[0]) ? ((res.choices as Json[])[0] as Json) : {};
  const msg = isObj(choice.message) ? choice.message : {};
  const content: Json[] = [];
  const t = text(msg.content);
  if (t) content.push({ type: "text", text: t });
  for (const c of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    if (!isObj(c) || !isObj(c.function)) continue;
    let input: unknown = {};
    try {
      input = JSON.parse(text(c.function.arguments) || "{}");
    } catch {
      input = {}; // a model that sends broken JSON gets an empty call, which the tool will refuse
    }
    content.push({ type: "tool_use", id: text(c.id) || `toolu_${Math.random().toString(36).slice(2, 12)}`, name: text(c.function.name), input: isObj(input) ? input : {} });
  }
  if (!content.length) content.push({ type: "text", text: "" });
  const fin = text(choice.finish_reason);
  const stop_reason = content.some((b) => b.type === "tool_use") ? "tool_use" : fin === "length" ? "max_tokens" : "end_turn";
  const u = isObj(res.usage) ? res.usage : {};
  return { id: `msg_${text(res.id).replace(/[^A-Za-z0-9]/g, "").slice(0, 24) || Math.random().toString(36).slice(2, 14)}`, type: "message", role: "assistant", model: asked, content, stop_reason, stop_sequence: null, usage: { input_tokens: Number(u.prompt_tokens) || 0, output_tokens: Number(u.completion_tokens) || 0 } };
}

// The same answer as the event stream Claude Code expects.
export function toSse(m: Message): string {
  const ev = (name: string, data: Json) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
  let out = ev("message_start", { message: { ...m, content: [], stop_reason: null, usage: { input_tokens: m.usage.input_tokens, output_tokens: 1 } } });
  m.content.forEach((b, index) => {
    if (b.type === "text") {
      out += ev("content_block_start", { index, content_block: { type: "text", text: "" } });
      if (text(b.text)) out += ev("content_block_delta", { index, delta: { type: "text_delta", text: text(b.text) } });
    } else {
      out += ev("content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      out += ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input ?? {}) } });
    }
    out += ev("content_block_stop", { index });
  });
  out += ev("message_delta", { delta: { stop_reason: m.stop_reason, stop_sequence: null }, usage: { output_tokens: m.usage.output_tokens } });
  out += ev("message_stop", {});
  return out;
}

const errorBody = (status: number, message: string) => ({ type: "error", error: { type: status === 429 ? "rate_limit_error" : status === 401 ? "authentication_error" : status === 404 ? "not_found_error" : status >= 500 ? "api_error" : "invalid_request_error", message } });
const approx = (v: unknown) => Math.ceil(JSON.stringify(v ?? "").length / 4);

export function handler(cfg: Config, fetchImpl: typeof fetch = fetch) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (req.method === "GET" && url.pathname.endsWith("/models")) return json({ data: [{ type: "model", id: cfg.models.default, display_name: cfg.models.default }], has_more: false });
    if (req.method !== "POST") return json(errorBody(404, "not found"), 404);
    let body: Json;
    try {
      body = (await req.json()) as Json;
    } catch {
      return json(errorBody(400, "body is not JSON"), 400);
    }
    if (!isObj(body)) return json(errorBody(400, "body must be a JSON object"), 400);
    if (url.pathname.endsWith("/count_tokens")) return json({ input_tokens: approx([body.system, body.messages, body.tools]) });
    if (!url.pathname.endsWith("/messages")) return json(errorBody(404, "not found"), 404);
    // A rate limit or a server hiccup is waited out (same model, so tiers stay honest): Retry-After if given, otherwise 2, 5, 10, 20 s.
    const wire = toOpenAI(body, cfg);
    const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const t0 = Date.now();
    let up: Response | undefined;
    let tries = 0;
    for (; tries <= (cfg.retries ?? 4); tries++) {
      try {
        up = await fetchImpl(`${cfg.base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${cfg.key}` }, body: JSON.stringify(wire) });
      } catch (e) {
        up = undefined;
        if (tries >= (cfg.retries ?? 4)) {
          cfg.log?.(`${String(wire.model)} unreachable after ${tries + 1} tries`);
          return json(errorBody(502, `upstream not reachable: ${(e as Error).message.slice(0, 100)}`), 502);
        }
      }
      if (up && up.status !== 429 && up.status < 500) break;
      if (tries >= (cfg.retries ?? 4)) break;
      const ra = Number(up?.headers.get("retry-after"));
      const wait = Math.min(60_000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : [2000, 5000, 10_000, 20_000][tries] ?? 20_000);
      cfg.log?.(`${String(wire.model)} ${up?.status ?? "down"}: waiting ${Math.round(wait / 1000)} s (try ${tries + 1})`);
      await sleep(wait);
    }
    if (!up) return json(errorBody(502, "upstream not reachable"), 502);
    const raw = await up.text();
    let res: Json = {};
    try {
      res = JSON.parse(raw) as Json;
    } catch {}
    if (!up.ok) {
      const msg = isObj(res.error) ? text(res.error.message) : text(res.error) || raw.slice(0, 200);
      return json(errorBody(up.status, `upstream ${up.status}: ${msg.slice(0, 300)}`), up.status);
    }
    const m = fromOpenAI(res, text(body.model));
    cfg.log?.(`${String(wire.model).padEnd(26)} ${up.status} ${((Date.now() - t0) / 1000).toFixed(1)}s in ${m.usage.input_tokens} out ${m.usage.output_tokens}${tries ? ` (${tries} retries)` : ""}${m.stop_reason === "tool_use" ? " tool" : ""}`);
    if (body.stream === true) return new Response(toSse(m), { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    return json(m);
  };
}

if (import.meta.main) {
  const key = process.env.UPSTREAM_KEY ?? "";
  const base = (process.env.UPSTREAM_BASE ?? "").replace(/\/$/, "");
  if (!key || !base) {
    console.error("set UPSTREAM_BASE and UPSTREAM_KEY (and PROXY_MODELS, a JSON object with a default model)");
    process.exit(2);
  }
  const models = JSON.parse(process.env.PROXY_MODELS ?? "{}") as Config["models"];
  if (!models.default) {
    console.error('PROXY_MODELS needs a "default" model, for example {"default":"some-model","haiku":"small-model"}');
    process.exit(2);
  }
  const server = Bun.serve({ port: Number(process.argv[2]) || 0, hostname: "127.0.0.1", idleTimeout: 255, fetch: handler({ base, key, models, maxTokens: Number(process.env.PROXY_MAX_TOKENS) || 8192, log: (l) => console.log(`${new Date().toISOString().slice(11, 19)} ${l}`) }) });
  console.log(`oai-proxy listening on http://127.0.0.1:${server.port} -> ${base}`);
}
