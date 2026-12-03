import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { LoadoutError } from "../../platform/errors";

// A server may echo a request header (a token) in an error; that text reaches the model, so header values and env values (secrets) are cut from it.
const reason = (e: unknown, spec: ServerSpec) =>
  [...Object.values(spec.headers ?? {}).flatMap((v) => [v, ...v.split(/\s+/).filter((x) => x.length >= 8)]), ...Object.values(spec.env).filter((v) => v.length >= 8)].filter(Boolean)
    .reduce((t, v) => t.replaceAll(v, "[redacted]"), String((e as Error)?.message ?? e).split("\n")[0]!).slice(0, 300);

// ARCH §7.12: downstream MCP servers started on first use, a few at a time, stopped when idle, restarted a limited number of times.
export interface ServerSpec { command?: string; url?: string; headers?: Record<string, string>; args: string[]; env: Record<string, string>; risk: "read" | "write" }
export interface PoolOpts { max?: number; idleMs?: number; callTimeoutMs?: number; startTimeoutMs?: number; now?: () => number; version?: string }
export interface ToolInfo { name: string; description?: string; inputSchema: unknown; annotations?: { readOnlyHint?: boolean } }

interface Live { client: Client; transport: StdioClientTransport | StreamableHTTPClientTransport; lastUsed: number; busy: number; tools?: ToolInfo[] }
// Proxy and certificate settings a package download behind a corporate network needs.
const PASS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"];
const RESTART_WINDOW = 10 * 60_000;
const MAX_STARTS = 3;

export class Pool {
  private live = new Map<string, Live>();
  private starting = new Map<string, Promise<Live>>();
  private crashes = new Map<string, number[]>(); // unexpected exits and failed starts, not stops on purpose
  private stopping = new Set<Live>();
  private timer?: ReturnType<typeof setInterval>;
  private max: number;
  private idleMs: number;
  private callMs: number;
  private startMs: number;
  private now: () => number;
  private version: string;

  constructor(o: PoolOpts = {}) {
    this.max = o.max ?? 4;
    this.idleMs = o.idleMs ?? 10 * 60_000;
    this.callMs = o.callTimeoutMs ?? 120_000;
    this.startMs = o.startTimeoutMs ?? 30_000;
    this.now = o.now ?? Date.now;
    this.version = o.version ?? "dev";
    this.timer = setInterval(() => void this.sweep(), Math.max(50, Math.min(this.idleMs / 2, 30_000)));
    this.timer.unref?.();
  }

  running = () => [...this.live.keys()];

  private async sweep(): Promise<void> {
    for (const [id, l] of this.live) if (l.busy === 0 && this.now() - l.lastUsed > this.idleMs) await this.stop(id);
  }

  private noteCrash(id: string): void {
    const t = this.now();
    this.crashes.set(id, [...(this.crashes.get(id) ?? []).filter((x) => t - x < RESTART_WINDOW), t]);
  }

  private async start(id: string, spec: ServerSpec): Promise<Live> {
    if ((this.crashes.get(id) ?? []).filter((x) => this.now() - x < RESTART_WINDOW).length >= MAX_STARTS) throw new LoadoutError("LO-401", `${id} failed or stopped 3 times in 10 minutes: not started again for now`, { id });
    // At the limit, the server used least recently (and not busy) makes room; LO-404 when every one is in use.
    const others = () => this.live.size + [...this.starting.keys()].filter((k) => k !== id).length;
    while (others() >= this.max) {
      const idle = [...this.live.entries()].filter(([, l]) => l.busy === 0).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      if (!idle) throw new LoadoutError("LO-404", "all downstream servers are busy", { max: this.max });
      await this.stop(idle[0]);
    }
    const passed = Object.fromEntries(PASS.filter((k) => process.env[k]).map((k) => [k, process.env[k]!]));
    // Reduced environment: the safe defaults, proxy and certificate settings, and what the item declares.
    // No redirects over HTTP: a custom auth header would follow one to another host.
    const transport = spec.url
      ? new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers: spec.headers, redirect: "error" } })
      : new StdioClientTransport({ command: spec.command!, args: spec.args, env: { ...getDefaultEnvironment(), ...passed, ...spec.env }, stderr: "ignore" });
    const client = new Client({ name: "loadout", version: this.version });
    const l: Live = { client, transport, lastUsed: this.now(), busy: 0 };
    transport.onclose = () => {
      if (this.live.get(id) === l) {
        this.live.delete(id);
        if (!this.stopping.has(l)) this.noteCrash(id);
      }
    };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => void (l.tools = undefined));
    try {
      await Promise.race([client.connect(transport), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("start timed out")), this.startMs).unref?.())]);
    } catch (e) {
      this.noteCrash(id);
      await transport.close().catch(() => {});
      throw new LoadoutError("LO-401", `${id} did not start: ${reason(e, spec)}`, { id });
    }
    this.live.set(id, l);
    return l;
  }

  async ensure(id: string, spec: ServerSpec): Promise<Live> {
    const have = this.live.get(id);
    if (have) {
      have.lastUsed = this.now();
      return have;
    }
    let p = this.starting.get(id);
    if (!p) {
      p = this.start(id, spec).finally(() => this.starting.delete(id));
      this.starting.set(id, p);
    }
    return p;
  }

  // The listed tools of a running server; never starts one.
  cached = (id: string): ToolInfo[] | undefined => this.live.get(id)?.tools;

  async tools(id: string, spec: ServerSpec, refresh = false): Promise<ToolInfo[]> {
    const l = await this.ensure(id, spec);
    if (refresh) l.tools = undefined;
    if (!l.tools) {
      try {
        const all: ToolInfo[] = [];
        let cursor: string | undefined;
        do {
          const r = await l.client.listTools(cursor ? { cursor } : undefined);
          all.push(...(r.tools as ToolInfo[]));
          cursor = r.nextCursor;
        } while (cursor && all.length < 1000);
        l.tools = all;
      } catch (e) {
        throw new LoadoutError("LO-402", `${id}: could not list tools: ${reason(e, spec)}`, { id });
      }
    }
    return l.tools;
  }

  async call(id: string, spec: ServerSpec, tool: string, args: Record<string, unknown>): Promise<unknown> {
    const l = await this.ensure(id, spec);
    l.lastUsed = this.now();
    l.busy++;
    try {
      return await l.client.callTool({ name: tool, arguments: args }, undefined, { timeout: this.callMs });
    } catch (e) {
      if (e instanceof McpError && e.code === ErrorCode.RequestTimeout) throw new LoadoutError("LO-403", `${id}/${tool} took longer than ${Math.round(this.callMs / 1000)} s`, { id, tool });
      throw new LoadoutError("LO-402", `${id}/${tool}: ${reason(e, spec)}`, { id, tool });
    } finally {
      l.busy--;
      l.lastUsed = this.now();
    }
  }

  async stop(id: string): Promise<void> {
    // A server still starting is closed once it is up; never wait here: callers sit in a serialized hook chain.
    const st = this.starting.get(id);
    if (st) {
      void st.then(() => this.stop(id), () => {});
      return;
    }
    const l = this.live.get(id);
    this.live.delete(id);
    if (l) {
      this.stopping.add(l); // closing on purpose is not a crash
      await l.client.close().catch(() => {});
      this.stopping.delete(l);
    }
  }

  async stopAll(): Promise<void> {
    clearInterval(this.timer);
    await Promise.allSettled([...this.live.keys()].map((id) => this.stop(id)));
  }
}
