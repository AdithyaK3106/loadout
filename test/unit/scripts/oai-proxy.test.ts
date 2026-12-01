import { expect, test } from "bun:test";
import { type Config, fromOpenAI, handler, pickModel, toOpenAI, toSse } from "../../../scripts/oai-proxy";

const cfg: Config = { base: "http://up/v1", key: "k-secret", models: { default: "big", haiku: "small" }, maxTokens: 4096 };

test("model names map by the word they contain, anything else gets the default", () => {
  expect(pickModel("claude-haiku-5-5", cfg.models)).toBe("small");
  expect(pickModel("opus", cfg.models)).toBe("big");
  expect(pickModel("", cfg.models)).toBe("big");
});

test("requests: system blocks, tool use and tool results, tools and limits", () => {
  const o: any = toOpenAI({
    model: "sonnet", max_tokens: 99999, temperature: 0.2, stop_sequences: ["X"],
    system: [{ type: "text", text: "be brief" }, { type: "text", text: "be kind" }],
    messages: [
      { role: "user", content: "list files" },
      { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "a.py" }] }, { type: "text", text: "thanks" }] },
    ],
    tools: [{ name: "Bash", description: "run", input_schema: { type: "object", properties: { command: { type: "string" } } } }],
    tool_choice: { type: "any" },
  }, cfg);
  expect(o.model).toBe("big");
  expect(o.max_tokens).toBe(4096);
  expect(o.stream).toBe(false);
  expect(o.stop).toEqual(["X"]);
  expect(o.messages.map((m: any) => m.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
  expect(o.messages[0].content).toBe("be brief\nbe kind");
  expect(o.messages[2].tool_calls[0]).toMatchObject({ id: "t1", type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } });
  expect(o.messages[3]).toMatchObject({ role: "tool", tool_call_id: "t1", content: "a.py" });
  expect(o.messages[4]).toMatchObject({ role: "user", content: "thanks" });
  expect(o.tools[0].function.parameters.properties.command.type).toBe("string");
  expect(o.tool_choice).toBe("required");
});

test("responses: text, tool calls with broken JSON, stop reasons, usage", () => {
  const a = fromOpenAI({ id: "chatcmpl-1", choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3 } }, "sonnet");
  expect(a).toMatchObject({ role: "assistant", model: "sonnet", stop_reason: "end_turn", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 10, output_tokens: 3 } });
  const b = fromOpenAI({ choices: [{ message: { content: null, tool_calls: [{ id: "c1", function: { name: "Bash", arguments: '{"command":"ls"}' } }, { id: "c2", function: { name: "Read", arguments: "{oops" } }] }, finish_reason: "tool_calls" }] }, "x");
  expect(b.stop_reason).toBe("tool_use");
  expect(b.content).toEqual([{ type: "tool_use", id: "c1", name: "Bash", input: { command: "ls" } }, { type: "tool_use", id: "c2", name: "Read", input: {} }]);
  expect(fromOpenAI({ choices: [{ message: { content: "cut" }, finish_reason: "length" }] }, "x").stop_reason).toBe("max_tokens");
  expect(fromOpenAI({}, "x").content).toEqual([{ type: "text", text: "" }]);
});

test("the event stream has the shape Claude Code reads", () => {
  const m = fromOpenAI({ choices: [{ message: { content: "hello", tool_calls: [{ id: "c1", function: { name: "Bash", arguments: '{"a":1}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 2 } }, "x");
  const events = [...toSse(m).matchAll(/event: (\w+)\ndata: (.*)\n/g)].map((x) => [x[1], JSON.parse(x[2]!)]);
  expect(events.map((e) => e[0])).toEqual(["message_start", "content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  expect(events[2]![1].delta).toEqual({ type: "text_delta", text: "hello" });
  expect(events[5]![1].delta).toEqual({ type: "input_json_delta", partial_json: '{"a":1}' });
  expect(events[7]![1]).toMatchObject({ delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } });
});

test("the handler end to end against a fake upstream: auth header, errors and the secret never in a reply", async () => {
  const seen: any[] = [];
  const fake = async (url: any, init: any) => {
    seen.push({ url: String(url), auth: init.headers.authorization, body: JSON.parse(init.body) });
    return seen.length === 3 ? new Response(JSON.stringify({ error: { message: "rate limited for k-secret" } }), { status: 429 }) : new Response(JSON.stringify({ id: "r", choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
  const h = handler({ ...cfg, retries: 0 }, fake as never);
  const post = (path: string, body: unknown) => h(new Request(`http://x${path}`, { method: "POST", body: JSON.stringify(body) }));
  const r1 = await post("/v1/messages", { model: "haiku", messages: [{ role: "user", content: "hi" }] });
  expect((await r1.json()).content[0].text).toBe("ok");
  expect(seen[0]).toMatchObject({ url: "http://up/v1/chat/completions", auth: "Bearer k-secret" });
  expect(seen[0].body.model).toBe("small");
  const r2 = await post("/v1/messages", { model: "x", stream: true, messages: [{ role: "user", content: "hi" }] });
  expect(r2.headers.get("content-type")).toBe("text/event-stream");
  const r3 = await post("/v1/messages", { model: "x", messages: [{ role: "user", content: "hi" }] });
  expect(r3.status).toBe(429);
  expect(((await r3.json()) as any).error.type).toBe("rate_limit_error");
  expect(((await (await post("/v1/messages/count_tokens", { messages: [{ role: "user", content: "a".repeat(400) }] })).json()) as any).input_tokens).toBeGreaterThan(90);
  expect((await h(new Request("http://x/v1/models"))).status).toBe(200);
  expect((await h(new Request("http://x/v1/messages", { method: "POST", body: "{" }))).status).toBe(400);
  expect((await post("/v1/messages", "text")).status).toBe(400);
  const down = await handler({ ...cfg, sleep: async () => {} }, (async () => { throw new Error("ECONNREFUSED"); }) as never)(new Request("http://x/v1/messages", { method: "POST", body: JSON.stringify({ messages: [] }) }));
  expect(down.status).toBe(502);
  expect(JSON.stringify(await down.json())).not.toContain("k-secret");
});

test("a rate limit is waited out on the same model, honouring Retry-After; other errors are not retried; the log has no key", async () => {
  const waits: number[] = [];
  const lines: string[] = [];
  let n = 0;
  const flaky = async () => (++n <= 2 ? new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: n === 1 ? { "retry-after": "3" } : {} }) : new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 2 } })));
  const h = handler({ ...cfg, sleep: async (ms) => void waits.push(ms), log: (l) => lines.push(l) }, flaky as never);
  const r = await h(new Request("http://x/v1/messages", { method: "POST", body: JSON.stringify({ model: "opus", messages: [{ role: "user", content: "hi" }] }) }));
  expect(r.status).toBe(200);
  expect(waits).toEqual([3000, 5000]);
  expect(lines.join("\n")).toMatch(/big\s+200/);
  expect(lines.join("\n")).toContain("2 retries");
  expect(lines.join("\n")).not.toContain("k-secret");
  // a client error is returned at once, and persistent 429s give up after the limit
  let m = 0;
  const bad = handler({ ...cfg, sleep: async () => {} }, (async () => (m++, new Response(JSON.stringify({ error: { message: "bad" } }), { status: 400 }))) as never);
  expect((await bad(new Request("http://x/v1/messages", { method: "POST", body: JSON.stringify({ messages: [] }) }))).status).toBe(400);
  expect(m).toBe(1);
  let k = 0;
  const always = handler({ ...cfg, retries: 2, sleep: async () => {} }, (async () => (k++, new Response("{}", { status: 429 }))) as never);
  expect((await always(new Request("http://x/v1/messages", { method: "POST", body: JSON.stringify({ messages: [] }) }))).status).toBe(429);
  expect(k).toBe(3);
});
