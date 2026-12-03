import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { writeFileAtomic } from "../platform/fsx";
import { itemSource, readLockState, runsInline, verifyItems } from "../core/registry/lock";
import { pidAlive } from "../platform/proc";
import { modeTexts, phaseModeIds } from "../core/activators/modes";
import { cardDir, readyCard } from "../core/cards/store";
import { enabledPluginNames } from "../core/plugins/migrate";
import { clearWinner, describeItem, rank } from "../core/planner/request";
import { expandMcp, httpHeaders, lspOf, mcpOf, projectData, proxyable } from "../core/mcp";
import { runToEnd } from "../platform/spawn";
import { Pool, type ServerSpec } from "./downstream/pool";
import { activateAgents } from "../core/activators/agents";
import { activateSkills, type ActCtx, ensureSkillsDir, gcLinks, releaseRun, releaseSession, releaseSkills } from "../core/activators/skills";
import { loadConfig } from "../core/config";
import { defaults as defaultSettings, loadSettings } from "../core/settings";
import { availableModel, fingerprint, isModelError, markUnavailable } from "../core/models";
import { isOff, pinsFor, readControls, selected } from "../core/controls";
import { inProject } from "../core/plugins/skills";
import { detectProject, type ProjectInfo } from "../core/detect";
import { type ReqEnv, unmet } from "../core/requirements";
import { appendRow, type DevRow, notice } from "../core/devmode";
import { logEvent, type EventKind } from "../core/events";
import { collapsePlan, splitScore, SPLIT_MIN } from "../core/planner/split";
import { applyOverrides, hasOverrides, parseOverrides, type Overrides } from "../core/overrides";
import { guardDecision, isMutating, PHASE_AGENT } from "../core/guard";
import { phaseAgentName } from "../core/runs/policies";
import { blank, blockOut, contextOut, denyOut, isAsyncLaunch, parseMaybeJson } from "../core/hookio";
import { newId } from "../core/ids";
import { type Lexicon, loadLexicon } from "../core/lexicon";
import { expandPlan } from "../core/planner/expand";
import { fallbackPlan } from "../core/planner/fallback";
import { validatePlan } from "../core/planner/validate";
import { loadRegistry, userItemsDir } from "../core/registry/load";
import { decide, tokens } from "../core/smartskip";
import { claudeVerdict, CRITERIA, needsSemantic, type SemanticInput, type Unavailable, type Verdict } from "../core/runs/semantic";
import { classify, looksLikeTestRun } from "../core/runs/areas";
import { MAX_SOFT_BLOCKS, phaseGuard, writesTests } from "../core/runs/phaseguard";
import { linkName } from "../core/activators/skills";
import { checkpointCard, QUESTION } from "../core/runs/card";
import { addSpend, capLine, capState, changeLedger, chargeAgent, estimatePhases, monthKey, readLedger, transcriptUsd } from "../core/spend";
import { chooseProfile, piecesFor } from "../core/runs/profiles";
import { fixedGate, inside } from "../core/runs/gates";
import { briefPath, buildRun, inputsOf, launchSpec, nextStep, phaseSkills, renderReport, SEVERITY, spawnFix, dropRedundantFix } from "../core/runs/runner";
import { type Await, type Finding, loadRun, type PhaseState, type Run, runDir, saveRun } from "../core/runs/store";
import { LoadoutError } from "../platform/errors";
import { loadSession, saveSession, type SessionState } from "../core/state/session";
import { activationSummary, ROUTE_LINE, routingInstruction } from "../core/templates";
import { inlineScout, type ScoutFn } from "../core/scout";
import { type IntentPlan, PHASE_KINDS, type Registry, RISKS } from "../core/types";
import { type Os, resolvePaths } from "../platform/paths";

type In = Record<string, unknown>;
type Out = Record<string, unknown>;
type Err = { error: { code: string; message: string; details?: unknown } };
type Result = { api_version: 1; plan_id: string; tier: string; applied: { phase: string; skills: { id: string; name: string; path: string }[]; agents: { id: string; name: string; path: string }[]; modes: string[]; mcp: string[] }; staged_phases: string[]; warnings: string[] };
interface Req { sid: string; prompt: string; createdAt: number; submitted?: Result; invalid?: number; overrides?: Overrides }

const TTL = 10 * 60_000;
const err = (code: string, message: string, details?: unknown): Err => ({ error: { code, message, ...(details ? { details } : {}) } });
const one = (v: unknown) => String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 300);
// Env var first; then the secrets backend (never read into the result, only "is it set").
export async function defaultGetSecret(name: string): Promise<string | undefined> {
  if (process.env[name]) return process.env[name];
  try {
    const { selectBackend } = await import("../platform/secrets");
    return (await selectBackend().get(name)) || undefined;
  } catch {
    return undefined;
  }
}
export async function defaultHasSecret(name: string): Promise<boolean> {
  if (process.env[name]) return true;
  try {
    const { selectBackend } = await import("../platform/secrets");
    return !!(await selectBackend().get(name));
  } catch {
    return false;
  }
}
// Which phase an Agent call ran: its description "loadout <key> <kind>" names it (several phases can share one lo-phase-<kind> agent);
// the agent name counts only for a call without such a description.
const isPhaseCall = (input: In | null) => (x: PhaseState) =>
  typeof input?.description === "string" && input.description.startsWith("loadout ") ? input.description === `loadout ${x.key} ${x.kind}` : typeof input?.subagent_type === "string" && PHASE_AGENT.test(input.subagent_type) && input.subagent_type === phaseAgentName(x.kind);
// A phase launch's description, "loadout <key> <kind>", read loosely (case, spacing): its key.
const phaseKeyOf = (d: unknown) => (typeof d === "string" ? /^loadout\s+(\S+)\s+[a-z]+$/i.exec(d.trim())?.[1] : undefined);
const MAX_HANDOUTS = 5; // hand-outs of one launch that never started before the run fails
// A launch entry's Agent call is in flight from its PreToolUse until it comes back; one that has not started in 2 minutes never will
// (an async launch returns no result to clear it).
const inFlight = (aw: Await | undefined, now: number) => aw?.sent !== undefined && now - aw.sent < 120_000;
const MAX_ACTIVE_MCP = 4; // downstream servers at once (ARCH §12)
const awaited = (run: Run, key: string) => run.awaiting_start?.find((w) => w.key === key);
const unawait = (run: Run, key: string) => {
  const left = (run.awaiting_start ?? []).filter((w) => w.key !== key);
  if (left.length) run.awaiting_start = left;
  else delete run.awaiting_start;
};
// Words for a main agent that reads loadout_next as "start the phase": it only hands out the launch values.
const LAUNCH_NOW = (keys: string[], again: boolean) => `${again ? `Phase ${keys.join(" and ")} ${keys.length > 1 ? "have" : "has"} not been started: no subagent was launched for ${keys.length > 1 ? "them" : "it"}. ` : ""}This call does not start phase ${keys.join(" or ")}. Now call the Agent tool ${keys.length > 1 ? `${keys.length} times in one message so the phases run at the same time, each` : "once"} with the subagent_type, model, effort, run_in_background (false), description and prompt of ${keys.length > 1 ? "one launch entry's agent" : "launch[0].agent"} exactly as given. Wait for the result: do not sleep, poll, read task files or do the phase's work yourself while it runs. When the subagent returns, loadout gives you the next launch; call loadout_next only if it does not. Never call loadout_phase_result yourself: the subagent does that. Do not read the brief file yourself; the subagent reads it.`;
const memo = (f: (n: string) => Promise<boolean>) => {
  const seen = new Map<string, Promise<boolean>>();
  return (n: string) => seen.get(n) ?? (seen.set(n, f(n)), seen.get(n)!);
};
const log = (msg: string) => console.error(`loadout: ${msg}`);
const MAX_PHASE_CARDS = 3;
// DOGFOOD #66: a downstream answer lands in the main context and is re-read every later turn, so its text is capped.
const MAX_CALL_CHARS = 8000;
// Image/audio `data` is billed as image tokens, not by base64 length, so it gets its own, much larger limit.
const MAX_BINARY_CHARS = 2_000_000;
export function capText(r: Record<string, unknown>, max: number): { res: Record<string, unknown>; cut: number } {
  // structuredContent repeats the answer as data: over the cap it goes, and stands in as cut text only when there is no other.
  const data = r.structuredContent === undefined ? "" : JSON.stringify(r.structuredContent);
  const big = data.length > max;
  if (!Array.isArray(r.content) && !big) return { res: r, cut: 0 };
  const items = (Array.isArray(r.content) ? r.content : []) as { type?: string; text?: unknown; data?: unknown; resource?: { text?: unknown; blob?: unknown } }[];
  const { structuredContent: _, ...bare } = r;
  const base = big ? bare : r;
  let left = max;
  let binLeft = MAX_BINARY_CHARS;
  let cut = 0;
  const content = (big && !items.some((c) => c?.type === "text") ? [...items, { type: "text", text: data }] : items).map((c) => {
    if (c?.type !== "text" || typeof c.text !== "string") {
      // image/audio `data` shares one binary budget; an embedded resource's text/blob is charged to the same text budget as text items
      const bin = typeof c?.data === "string" ? c.data.length : 0;
      const txt = (typeof c?.resource?.text === "string" ? c.resource.text.length : 0) + (typeof c?.resource?.blob === "string" ? c.resource.blob.length : 0);
      if (bin <= binLeft && txt <= left) {
        binLeft -= bin;
        left -= txt;
        return c;
      }
      const size = bin + txt;
      cut += size;
      return { type: "text", text: `[loadout] ${c?.type ?? "item"} of ${size} characters dropped.` };
    }
    const keep = c.text.slice(0, Math.max(0, left));
    cut += c.text.length - keep.length;
    left -= keep.length;
    return { ...c, text: keep };
  });
  if (cut) content.push({ type: "text", text: `[loadout] ${cut} of ${max - left + cut} characters cut. Narrow the call (a path, a smaller pattern, fewer results) rather than raising max_chars.` });
  // text that survived whole while the data was dropped: report the data's size
  if (big && !cut) return { res: { ...base, content: [...content, { type: "text", text: `[loadout] ${data.length} characters of structured data dropped. Narrow the call.` }] }, cut: data.length };
  return { res: cut ? { ...base, content } : r, cut };
}

export class Gateway {
  private requests = new Map<string, Req>();
  private sids = new Set<string>();
  private sid?: string; // the session bound most recently (a /clear rebinds)
  private chain: Promise<unknown> = Promise.resolve();
  private detected = new Map<string, { at: number; info: ProjectInfo }>();
  private refs = new Map<string, string>(); // lowercase id or alias -> id
  private headless = false;

  private constructor(
    private home: string,
    private claude: string,
    private project: string,
    private registry: Registry,
    private lexicon: Lexicon,
    private token: string,
    private now: () => number,
    private platform: string,
    private env: { hasBinary: (n: string) => boolean; hasSecret: (n: string) => Promise<boolean>; getSecret: (n: string) => Promise<string | undefined> },
    private pool: Pool,
    private semanticCheck: (i: SemanticInput) => Promise<Verdict | Unavailable | undefined>,
    private scout: ScoutFn,
  ) {}

  private offered = new Map<string, { prompt: string; hash: string; overrides: Overrides & { pins: string[] }; followup: boolean }>();
  private month?: { key: string; spent: number; ignore: boolean; calls: number };
  private routed = new Set<string>(); // sessions whose last offered prompt was routed

  static async create(o: { os: Os; registryDir: string; lexiconFile: string; now?: () => number; hasBinary?: (n: string) => boolean; semantic?: (i: SemanticInput) => Promise<Verdict | Unavailable | undefined>; hasSecret?: (n: string) => Promise<boolean>; getSecret?: (n: string) => Promise<string | undefined>; pool?: ConstructorParameters<typeof Pool>[0]; version?: string; scout?: ScoutFn }): Promise<Gateway> {
    const p = resolvePaths(o.os);
    const [registry, lexicon, cfg] = await Promise.all([loadRegistry(o.registryDir, userItemsDir(p.home)), loadLexicon(o.lexiconFile), loadConfig(p.home)]);
    for (const w of [...registry.warnings, ...registry.userWarnings]) log(`registry: ${w}`);
    const e = o.os.env;
    const gw = new Gateway(p.home, p.claude, p.project, registry, lexicon, cfg.hook_token, o.now ?? Date.now, o.os.platform, { hasBinary: o.hasBinary ?? ((n) => Bun.which(n) !== null), hasSecret: o.hasSecret ?? defaultHasSecret, getSecret: o.getSecret ?? defaultGetSecret }, new Pool({ ...o.pool, version: o.version ?? o.pool?.version }), o.semantic ?? ((i) => claudeVerdict(i, { os: o.os })), o.scout ?? inlineScout({ os: o.os, model: async () => (await loadSettings(p.home)).settings.scout_model }));
    // S14: `claude -p` gives its MCP servers CLAUDE_CODE_ENTRYPOINT=sdk-cli (observed, undocumented); LOADOUT_HEADLESS=1 is the documented override.
    gw.devOn = e.LOADOUT_DEV === "1";
    gw.headless = e.LOADOUT_HEADLESS === "1" || e.CLAUDE_CODE_ENTRYPOINT === "sdk-cli" || e.CLAUDE_CODE_SESSION_ATTENDED === "0";
    const ls = await readLockState(p.home);
    if (ls.state === "absent") log("registry: no lock file (run `loadout registry build`); library content is not verified");
    if (ls.state === "invalid") log("registry: lock file is unreadable or has the wrong schema; library content is not verified (run `loadout registry build`)");
    await ensureSkillsDir(p.claude).catch((e) => log(`cannot create skills dir: ${e}`));
    await gcLinks(gw.ctx(""), pidAlive).catch((e) => log(`link gc failed: ${e}`));
    return gw;
  }

  // FR-A6 / FR-S2: id -> why it cannot be activated. Fails open to "no restrictions" if the controls file is unreadable.
  private async blocked(ids: string[], dir: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const controls = await readControls(this.home);
    const env: ReqEnv = { platform: this.platform, project: this.project_(dir), hasBinary: this.env.hasBinary, hasSecret: memo(this.env.hasSecret), trusted: controls.trusted, selected: (it) => selected(controls, it) && inProject(it.id, dir) };
    for (const id of new Set(ids)) {
      const it = this.registry.items.get(id);
      let why = it ? await unmet(it, env).catch(() => undefined) : undefined;
      if (!why && it) for (const k of mcpOf(it)?.secrets ?? []) if (!(await env.hasSecret(k))) why = `needs the secret ${k}: run "loadout secrets set ${k}"`;
      if (why) out.set(id, why.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 120));
    }
    return out;
  }

  private get fp() {
    return fingerprint(process.env);
  }

  private resolveRef = (ref: string): string | undefined => {
    if (!this.refs.size) {
      for (const it of this.registry.items.values()) for (const k of [...it.aliases, it.id]) this.refs.set(k.toLowerCase(), it.id);
      for (const it of this.registry.items.values()) this.refs.set(it.id.toLowerCase(), it.id); // an id beats another item's alias
    }
    return this.refs.get(ref.toLowerCase());
  };

  private ev(sid: string, kind: EventKind, data: Record<string, unknown>): Promise<void> {
    return logEvent(this.home, sid, kind, data, this.now());
  }

  private project_(dir: string): ProjectInfo {
    const t = this.now();
    const hit = this.detected.get(dir);
    if (hit && t - hit.at < 60_000) return hit.info;
    const info = detectProject(dir);
    this.detected.set(dir, { at: t, info });
    return info;
  }

  private ctx(sessionId: string): ActCtx {
    return { home: this.home, claude: this.claude, sessionId, pid: process.pid };
  }

  // One state change at a time: the gateway is the single writer of session files.
  // Dev mode: the turn being measured, per session. Closed at Stop, or by the next prompt when a turn never stopped.
  private turns = new Map<string, DevRow>();
  private devOn = false;

  private async closeTurn(sid: string | undefined): Promise<DevRow | undefined> {
    const row = sid ? this.turns.get(sid) : undefined;
    if (!row) return undefined;
    this.turns.delete(sid!);
    // Dev mode never breaks a hook: an unreadable session only costs the row its add-on list.
    row.items = await loadSession(this.home, sid!, this.project, process.pid).then((s) => Object.values(s.active).flat(), () => []);
    await appendRow(this.home, row).catch((e) => log(`dev row not written: ${e}`));
    return row;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const r = this.chain.then(fn, fn);
    this.chain = r.catch(() => {});
    return r;
  }

  // Token check, session bind, fail-open, save.
  private hook(name: string, i: In, fn: (s: SessionState) => Promise<Out>): Promise<Out> {
    return this.serial(async () => {
      try {
        if (i.hook_token !== this.token) {
          log(`LO-110 ${name}: bad hook token`);
          return {};
        }
        const sid = blank(i.session_id);
        if (!sid) return {};
        const s = await loadSession(this.home, sid, blank(i.cwd) ?? this.project, process.pid);
        s.gateway_pid = process.pid; // a resumed session keeps its old file, but this gateway is the live one
        this.sid = sid;
        this.sids.add(sid);
        const out = await fn(s);
        await saveSession(this.home, s);
        return out;
      } catch (e) {
        log(`LO-900 ${name}: ${e instanceof Error ? e.message : e}`);
        return {};
      }
    });
  }

  private takeSummary(s: SessionState): string | undefined {
    const t = s.pending_summary;
    delete s.pending_summary;
    return t;
  }

  // DOGFOOD #46: the plan note of a run that has not started carries its first launch, saving the main agent a loadout_next turn.
  // Only where the scout's return is reported (its Agent result or task notification): a user's later prompt may find an abandoned run.
  private async summaryWithLaunch(s: SessionState, launch = true): Promise<string | undefined> {
    const t = this.takeSummary(s);
    const call = `Now: call mcp__loadout__loadout_next with run_id "${s.run_id}" to launch the first phase.`;
    if (!launch || !t || !s.run_id || !t.includes(call)) return t;
    const run = await loadRun(s.project_dir, s.run_id).catch(() => undefined);
    if (!run || run.session_id !== s.session_id || run.status !== "running" || run.awaiting_start?.length || run.phases.some((p) => p.status !== "pending")) return t;
    const next = await this.handOut(s, run, await this.nextOf(s, run));
    return next?.startsWith("[loadout] Next: {") ? `${t.replace(call, "Now: launch the first phase with the [loadout] Next entry below.")}\n\n${next}` : t;
  }

  // §7.1: a run in progress owns the conversation. `+route` or `!raw` still win.
  private async runGate(s: SessionState, o: Overrides): Promise<{ kind: "skip"; reason: "checkpoint_reply" | "run_active" } | undefined> {
    if (!s.run_id || o.route || o.raw) return undefined;
    const run = await loadRun(s.project_dir, s.run_id).catch(() => undefined);
    if (!run || run.session_id !== s.session_id) return undefined;
    if (run.status === "paused") return undefined;
    if (run.status === "awaiting_checkpoint" && this.now() - Date.parse(run.updated_at) < 24 * 3_600_000) return { kind: "skip", reason: "checkpoint_reply" };
    // A run nobody touched for 30 minutes is abandoned: ordinary routing resumes.
    if ((run.status === "running" || run.status === "phase1") && this.now() - Date.parse(run.updated_at) < 30 * 60_000) return { kind: "skip", reason: "run_active" };
    return undefined;
  }

  // DOGFOOD #62/#86: /load runs the scout inside the prompt hook, but outside the state queue, so other hooks never wait on it.
  async hookPrompt(i: In): Promise<Out> {
    if (!this.devOn) return this.onPrompt(i);
    const sid = i.hook_token === this.token ? blank(i.session_id) : undefined;
    const t0 = performance.now();
    await this.closeTurn(sid);
    const row: DevRow = { ts: new Date(this.now()).toISOString(), routed: false, items: [], subagents: [], hook_ms: 0, cost_usd: 0 };
    if (sid) this.turns.set(sid, row);
    const out = await this.onPrompt(i);
    row.hook_ms = performance.now() - t0;
    return out;
  }

  private async onPrompt(i: In): Promise<Out> {
    let later: { id: string; input: object; texts: (string | undefined)[] } | undefined;
    const out = await this.hook("_hook_prompt", i, async (s) => {
      s.turn = (s.turn ?? 0) + 1;
      const raw = typeof i.prompt === "string" ? i.prompt : "";
      const o = parseOverrides(raw, this.resolveRef);
      const prompt = o.clean;
      const controls = await readControls(this.home);
      const d0 = decide(raw, { vocab: s.vocab, cronPrompts: s.cron_prompts }, this.lexicon, this.registry.terms, o);
      // Machine prompts and !raw come before the run checks (§7.1).
      const off = isOff(controls, s.project_dir);
      if (off) {
        s.needs_scout = false; // nothing may stay pending while routing is off
        delete s.pending_request;
      }
      const gated = off ? ({ kind: "skip", reason: "off" } as const) : d0.kind === "skip" && (d0.reason === "machine" || d0.reason === "raw") ? d0 : (await this.runGate(s, o)) ?? d0;
      // Only an explicit /load, +route or +<id> prompt routes unless routing.default is "auto". In "coding" mode the model
      // decides: every other prompt (short ones too) is offered with the one fixed line.
      const mode = (await loadSettings(this.home)).settings.routing.default;
      const explicit = o.route || o.force.length > 0;
      const offer = mode === "coding" && !explicit && (gated.kind === "route" || gated.reason === "followup");
      const rawDefault = mode === "raw" && gated.kind === "route" && !explicit;
      let d = offer ? ({ kind: "skip", reason: "offered" } as const) : rawDefault ? ({ kind: "skip", reason: "raw_default" } as const) : gated;
      // At the cap nothing new is scouted; a big job already started goes on.
      const cap = offer || d.kind === "route" ? await this.capped() : undefined;
      if (cap?.hit) d = { kind: "skip", reason: "capped" } as const;
      this.offered.delete(s.session_id); // a newer prompt replaces the one that was waiting
      this.routed.delete(s.session_id);
      const texts = [await this.summaryWithLaunch(s, d.kind === "skip" && d.reason === "machine")];
      // Every Agent call is async now: the notification is the only sign that a phase agent ended.
      const ended = d.kind === "skip" && d.reason === "machine" ? /^\s*<task-notification[\s\S]*?\b(loadout \S+ [a-z]+)\b/.exec(raw)?.[1] : undefined;
      if (ended) texts.push(await this.nextAfterPhase(s, { tool_name: "Agent" }, { description: ended }));
      if (d.kind === "skip" && d.reason === "checkpoint_reply") texts.push(`[loadout] Run ${s.run_id} awaits the user's decision. If this message answers the checkpoint question, call mcp__loadout__loadout_run_decide with run_id "${s.run_id}".`);
      const hash = createHash("sha256").update(raw).digest("hex").slice(0, 16);
      if (hasOverrides(o)) await this.ev(s.session_id, "override", { raw: o.raw, route: o.route, fast: o.fast, split: o.split, profile: o.profile, force: o.force, suppress: o.suppress, models: o.models, mode2: o.mode2 });
      await this.ev(s.session_id, d.kind === "route" ? "route" : "skip", { prompt_hash: hash, words: raw.split(/\s+/).filter(Boolean).length, ...(d.kind === "skip" ? { reason: d.reason } : {}) });
      // Pins join the forced items of this request without making every prompt route (-id still wins).
      const pins = () => pinsFor(controls, s.project_dir).map((p) => this.resolveRef(p)).filter((p): p is string => !!p && !o.suppress.includes(p));
      if (cap?.hit) texts.push(await this.capNotice(cap));
      if (offer && !cap?.hit) {
        // Nothing is pending or guarded until the model calls loadout_route; the exact prompt waits here for it.
        s.needs_scout = false;
        delete s.pending_request;
        this.offered.set(s.session_id, { prompt, hash, overrides: { ...o, pins: pins() }, followup: gated.kind === "skip" });
        texts.push(ROUTE_LINE);
      }
      const turn = this.turns.get(s.session_id);
      if (turn && d.kind === "route") turn.routed = true;
      if (d.kind === "route") {
        const id = this.openRequest(s, prompt, hash, { ...o, pins: pins() });
        s.needs_scout = true;
        if (o.load) {
          later = { id, input: await this.scoutInput(s, this.requests.get(id)!, id), texts };
          return {};
        }
        texts.push(routingInstruction(id));
      }
      return this.promptOut(texts);
    });
    return later ? this.scoutInline(i, later) : out;
  }

  // SIMPLIFY §8: the month total is kept in memory; the ledger is read again every 5 scout calls (and when a new month starts).
  private async capped(): Promise<{ spent: number; cap: number | "none"; hit: boolean }> {
    const key = monthKey(this.now());
    const { settings } = await loadSettings(this.home);
    const state = () => capState({ scout: this.month!.spent, workers: 0, ignore: this.month!.ignore }, settings.spend_cap);
    // While paused nothing counts the calls up, so read every time: the user may have ignored the cap elsewhere.
    if (!this.month || this.month.key !== key || this.month.calls >= 5 || state().hit) {
      const l = await readLedger(this.home, this.now());
      this.month = { key, spent: l.scout + l.workers, ignore: l.ignore, calls: 0 };
    }
    return state();
  }

  private async capNotice(c: { spent: number; cap: number | "none" }): Promise<string | undefined> {
    if (c.cap === "none") return undefined;
    const cap = c.cap;
    let news = false;
    await changeLedger(this.home, (l) => void ((news = l.told !== cap), (l.told = cap)), this.now()).catch((e) => log(`cap notice not recorded: ${e}`));
    return news ? capLine(c.spent, cap) : undefined;
  }

  // Every scout call is paid for, whether or not it gave a usable plan.
  private async runScout(input: object): Promise<Awaited<ReturnType<ScoutFn>>> {
    const found = await this.scout(input).catch((e) => ({ why: String(e).slice(0, 80) }));
    const usd = "costUsd" in found ? (found.costUsd ?? 0) : 0;
    if (this.month) (this.month.calls++, (this.month.spent += usd));
    const turn = this.sid ? this.turns.get(this.sid) : undefined;
    if (turn) turn.cost_usd += usd;
    await addSpend(this.home, "scout", usd, this.now()).catch((e) => log(`spend not recorded: ${e}`));
    return found;
  }

  private async charge(i: In, kind: "scout" | "workers"): Promise<void> {
    const id = blank(i.agent_id);
    const file = blank(i.agent_transcript_path);
    if (!id || !file) return;
    const usd = transcriptUsd(await readFile(file, "utf8").catch(() => ""));
    const added = await chargeAgent(this.home, id, kind, usd, this.now()).catch((e) => (log(`spend not recorded: ${e}`), 0));
    if (this.month) this.month.spent += added;
    const turn = this.turns.get(String(i.session_id));
    if (turn) turn.cost_usd += added;
  }

  // The plan card says what the job may cost and what is left of the cap.
  private async costLine(run: Run): Promise<string> {
    const { spent, cap } = await this.capped();
    const est = estimatePhases(run.phases.filter((p) => p.status !== "done" && p.runs_in === "subagent").map((p) => p.model));
    return `Estimated cost: about $${est.toFixed(2)}${cap === "none" ? " (no spend cap)" : `; $${Math.max(0, cap - spent).toFixed(2)} left of the $${cap} monthly cap`}`;
  }

  private openRequest(s: SessionState, prompt: string, hash: string, overrides: Overrides & { pins: string[] }): string {
    const id = newId("rq");
    const t = this.now();
    for (const [k, r] of this.requests) if (t - r.createdAt > 2 * TTL) this.requests.delete(k);
    this.requests.set(id, { sid: s.session_id, prompt, createdAt: t, overrides });
    s.guard_fired = false;
    s.pending_request = { id, prompt_hash: hash, created_at: new Date(t).toISOString(), scout_running: false };
    s.vocab = [...new Set([...s.vocab, ...tokens(prompt).filter((x) => this.registry.terms.has(x))])];
    return id;
  }

  // The loadout_route tool (SIMPLIFY §2): scout the prompt that is waiting, switch its add-ons on and say what they are.
  // The scout runs outside the state queue, so hooks never wait on it.
  async route(): Promise<string> {
    let l: { id: string; input: object; sid: string; dir: string } | undefined;
    const early = await this.serial(async () => {
      const sid = this.sid;
      const w = sid ? this.offered.get(sid) : undefined;
      if (!sid || !w) return sid && this.routed.has(sid) ? "[loadout] This prompt is already routed. Go on with the task." : "[loadout] There is nothing to route. Go on with the task.";
      this.offered.delete(sid);
      if ((await this.capped()).hit) return "[loadout] Routing is paused: the monthly spend cap is reached. Go on with the task.";
      this.routed.add(sid);
      const turn = this.turns.get(sid);
      if (turn) turn.routed = true;
      const s = await loadSession(this.home, sid, this.project, process.pid);
      // A short follow-up ("yes, do it") says nothing new: re-scouting it would drop the add-ons the task already has.
      if (w.followup && (s.active.skills.length || s.active.agents?.length)) return "[loadout] Keep the add-ons already active. Go on with the task.";
      const id = this.openRequest(s, w.prompt, w.hash, w.overrides);
      // As in the other routing path: no edit before the plan is in place.
      s.needs_scout = true;
      s.pending_request!.scout_running = true;
      await saveSession(this.home, s);
      await this.ev(sid, "route", { prompt_hash: w.hash, words: w.prompt.split(/\s+/).filter(Boolean).length, via: "tool" });
      l = { id, sid, dir: s.project_dir, input: await this.scoutInput(s, this.requests.get(id)!, id) };
      return undefined;
    });
    if (!l) return early!;
    const t0 = this.now();
    const found = await this.runScout(l.input);
    const v = "value" in found ? validatePlan(found.value, this.registry) : undefined;
    const done = "[loadout] No add-ons for this one. Go on with the task.";
    return this.serial(async () => {
      try {
        const s = await loadSession(this.home, l!.sid, l!.dir, process.pid);
        await this.ev(s.session_id, "scout", { inline: true, ok: !!v?.ok, ms: this.now() - t0, ...("costUsd" in found ? { cost_usd: found.costUsd } : { why: found.why }) });
        const req = this.requests.get(l!.id);
        if (!req || s.pending_request?.id !== l!.id) return done; // a newer prompt took over
        if (v?.ok) await this.apply(s, req, v.plan, false);
        else await this.applyFallback(s);
        const text = await this.summaryWithLaunch(s, true);
        await saveSession(this.home, s);
        return text || done;
      } catch (e) {
        log(`LO-900 loadout_route: ${e instanceof Error ? e.message : e}`);
        return done;
      }
    });
  }

  private promptOut(texts: (string | undefined)[]): Out {
    const text = texts.filter(Boolean).join("\n\n");
    return text ? contextOut("UserPromptSubmit", text) : {};
  }

  hookPreTool(i: In): Promise<Out> {
    return this.hook("_hook_pre_tool", i, async (s) => {
      const tu = blank(i.tool_use_id);
      if (tu) s.tool_callers[tu] = { agent_type: blank(i.agent_type), agent_id: blank(i.agent_id), ts: this.now() };
      const bound = await this.boundPhase(s, blank(i.agent_id));
      const own = await this.launchGuard(s, i, bound);
      if (own) {
        await this.ev(s.session_id, "guard", { reason: own.slice(0, 160), tool: String(i.tool_name ?? "") });
        return denyOut(own);
      }
      const d0 = guardDecision({ tool_name: String(i.tool_name ?? ""), tool_input: i.tool_input, agent_type: blank(i.agent_type) }, { ...s, request: s.pending_request });
      const asked = i.tool_name === "mcp__loadout__loadout_phase_result" || i.tool_name === "mcp__loadout__loadout_card" ? (parseMaybeJson(i.tool_input) as { run_id?: unknown; phase?: unknown } | null) : null;
      // A bound phase agent reports its own phase only.
      const d = d0.kind !== "deny" && bound && asked && (asked.run_id !== bound.run.run_id || asked.phase !== bound.phase.key) ? { kind: "deny" as const, reason: "own-phase-only tool" } : d0;
      if (d.kind === "deny") {
        if (!/-only tool$/.test(d.reason)) s.guard_fired = true;
        await this.ev(s.session_id, "guard", { reason: d.reason, tool: String(i.tool_name ?? "") });
        if (bound) await this.phaseToolEvent(s, bound, i, false);
        return denyOut(d.reason);
      }
      if (d.kind === "none" && bound) {
        const input = parseMaybeJson(i.tool_input);
        const v = phaseGuard(String(i.tool_name ?? ""), input, { projectDir: s.project_dir, phase: bound.phase, runId: bound.run.run_id, scratch: bound.run.scratch, profile: bound.run.profile, hasTestRunner: !!this.project_(s.project_dir).test_runner });
        if (v.kind === "deny") {
          // Soft denials (test-first, write area) block twice per phase, then let the call through and say so: a wrongly classified path must not fail a run.
          const counter = v.release === "test_first" ? "test_first_blocks" : v.release === "area" ? "area_blocks" : undefined;
          const released = counter !== undefined && (bound.phase[counter] ?? 0) >= MAX_SOFT_BLOCKS;
          await this.ev(s.session_id, "guard", { reason: released ? `${v.release} released after ${MAX_SOFT_BLOCKS} blocks` : v.reason.slice(0, 160), tool: String(i.tool_name ?? ""), phase: bound.phase.key });
          if (!released) {
            if (counter) {
              bound.phase[counter] = (bound.phase[counter] ?? 0) + 1;
              await saveRun(s.project_dir, bound.run);
            }
            await this.phaseToolEvent(s, bound, i, false);
            return denyOut(v.reason);
          }
        }
        if (writesTests(String(i.tool_name ?? ""), input, s.project_dir) && !bound.phase.wrote_test) {
          bound.phase.wrote_test = true;
          await saveRun(s.project_dir, bound.run);
        }
      }
      if (bound) await this.phaseToolEvent(s, bound, i, true);
      if (d.kind === "allow_fallback") {
        await this.ev(s.session_id, "guard", { reason: "allowed after one block", tool: String(i.tool_name ?? "") });
        await this.applyFallback(s);
      }
      return this.delegate(s, i);
    });
  }

  // SIMPLIFY §10: a subagent loadout did not start is told the names of the skills picked for this task. updatedInput replaces the
  // whole input, so every key is copied. Never for read-only Explore, nor for framework agents, which have their own pipeline.
  private async delegate(s: SessionState, i: In): Promise<Out> {
    if ((i.tool_name !== "Agent" && i.tool_name !== "Task") || blank(i.agent_id)) return {};
    const input = parseMaybeJson(i.tool_input) as In | null;
    const type = String(input?.subagent_type ?? "");
    const skip = !input || typeof input.prompt !== "string" || !s.active.skills.length || /^(Explore|loadout-scout|lo-phase-.*|gsd-.*)$/.test(type);
    const names = skip ? [] : s.active.skills.slice(0, 3).map(linkName);
    // Phase agents are recorded when they start, with their phase's add-ons.
    if (!/^(loadout-scout|lo-phase-.*)$/.test(type)) this.turns.get(s.session_id)?.subagents.push({ type: type.slice(0, 60) || "subagent", addons: names });
    if (skip) return {};
    await this.ev(s.session_id, "delegate", { agent_type: type.slice(0, 60), skills: names });
    return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...input, prompt: `${input.prompt}\n\nuse these skills: ${names.join(", ")}` } } };
  }

  // Each hand-out is launched once: an Agent call for a phase entry is allowed only for the phase awaiting its start, while no call for
  // it is in flight (a loadout_next racing SubagentStart, or a stale entry used after its phase finished, would start a second agent).
  // A lo-phase agent that is not bound to a phase is not one loadout started: it may not report or change files while a run is going.
  private async launchGuard(s: SessionState, i: In, bound: unknown): Promise<string | undefined> {
    const tool = String(i.tool_name ?? "");
    const type = blank(i.agent_type);
    const input = parseMaybeJson(i.tool_input) as In | null;
    const key = phaseKeyOf(input?.description);
    // Any lo-phase-* launch counts, whatever its description: SubagentStart binds by agent type.
    const launch = !blank(i.agent_id) && (tool === "Agent" || tool === "Task") && (key || (typeof input?.subagent_type === "string" && PHASE_AGENT.test(input.subagent_type)));
    const rogue = !bound && type && PHASE_AGENT.test(type) && (tool === "mcp__loadout__loadout_phase_result" || isMutating(tool, i.tool_input));
    if ((!launch && !rogue) || !s.run_id) return undefined;
    const run = await loadRun(s.project_dir, s.run_id).catch(() => undefined);
    if (!run || run.session_id !== s.session_id || run.status !== "running") return undefined;
    if (rogue) return `${type} was not started by loadout for a phase of run ${run.run_id}: it may not report or change files`;
    if (!key) return `launch phase agents only with a launch entry from the latest [loadout] Next (description "loadout <key> <kind>")`;
    const aw = awaited(run, key);
    const live = run.phases.some((x) => x.key === key && x.agent_ids?.length);
    if (!aw || live || inFlight(aw, this.now())) return `phase ${key} already launched or finished: follow the latest [loadout] Next`;
    const phase = run.phases.find((x) => x.key === key);
    if (phase && input?.subagent_type !== phaseAgentName(phase.kind)) return `phase ${key} runs as ${phaseAgentName(phase.kind)}: use its launch entry exactly as given`;
    const want = phase?.effort;
    if (want && input?.effort !== want) await this.ev(s.session_id, "error", { reason: "launch effort differs", phase: key, want, got: String(input?.effort ?? "none") });
    aw.sent = this.now();
    aw.at = aw.sent; // SubagentStart binds within 10 minutes of this, not of the first hand-out
    aw.tu = blank(i.tool_use_id);
    await saveRun(s.project_dir, run);
    return undefined;
  }

  hookPostTool(i: In): Promise<Out> {
    return this.hook("_hook_post_tool", i, async (s) => {
      const input = parseMaybeJson(i.tool_input) as In | null;
      if (i.tool_name === "CronCreate" && typeof input?.prompt === "string") s.cron_prompts.push(input.prompt);
      await this.toolEvent(s, i, input);
      const failure = await this.modelFailure(s, i, input);
      await this.recordUsage(s, i, input);
      if (i.tool_name === "Bash" && typeof input?.command === "string" && blank(i.agent_id)) {
        const out = typeof i.tool_response === "string" ? i.tool_response : JSON.stringify(i.tool_response ?? "");
        // A pipeline such as `pytest | tail` exits 0 even when tests fail: the runner's own summary line says it.
        if (/\b\d+ (failed|failing)\b|\bFAILED\b|\bTests?:\s+\d+ failed|\bFAIL\b|AssertionError/.test(out)) {
          const bound = await this.boundPhase(s, blank(i.agent_id));
          if (bound) await this.markRed(s, bound, input.command);
        }
      }
      const isScout = (i.tool_name === "Agent" || i.tool_name === "Task") && input?.subagent_type === "loadout-scout";
      if (isScout && s.pending_request) {
        const req = this.requests.get(s.pending_request.id);
        if (isAsyncLaunch(i.tool_response)) {
          // A plan submitted before this hook already sits in pending_summary.
          if (!req?.submitted) s.pending_request.scout_running = true;
        } else if (!req?.submitted) {
          await this.applyFallback(s);
        }
      }
      if (!isScout && blank(i.agent_id)) return {}; // subagent tool calls cannot reach the main agent
      const next = failure || isScout ? undefined : await this.nextAfterPhase(s, i, input);
      const text = [await this.summaryWithLaunch(s), failure, next].filter(Boolean).join("\n\n");
      return text ? contextOut("PostToolUse", text) : {};
    });
  }

  // A phase's Agent call came back to the main agent: hand it the next launch (or the end-of-run note) so it skips a loadout_next call.
  private async nextAfterPhase(s: SessionState, i: In, input: In | null): Promise<string | undefined> {
    const key = phaseKeyOf(input?.description);
    // An async launch returns at once, before SubagentStart binds the phase: handing out a launch now would start it twice.
    if ((i.tool_name !== "Agent" && i.tool_name !== "Task") || !key || !s.run_id || isAsyncLaunch(i.tool_response)) return undefined;
    const run = await loadRun(s.project_dir, s.run_id).catch(() => undefined);
    const p = run?.session_id === s.session_id ? run.phases.find((x) => x.key === key) : undefined;
    if (!run || !p) return undefined;
    const ended = await this.endedUnreported(s, run, p);
    if (ended) return ended;
    // A parallel pair comes back together: the second return finds the next phase already handed out.
    if (p.parallel_group && run.awaiting_start?.some((w) => !w.sent && run.phases.find((x) => x.key === w.key)?.parallel_group !== p.parallel_group)) return undefined;
    if (p.status === "running" && !awaited(run, p.key)) return `[loadout] Phase ${p.key} has not reported; call loadout_next.`;
    return this.handOut(s, run, await this.nextOf(s, run, p.key));
  }

  // The [loadout] Next text for a nextOf result (shared by a phase's return and the plan note).
  private async handOut(s: SessionState, run: Run, n: Awaited<ReturnType<Gateway["nextOf"]>>): Promise<string | undefined> {
    if ("error" in n) return undefined;
    // Context text is built from templates only: a launch whose prompt carries the brief itself (its file could not be written) holds
    // handoff text written by subagents, so it goes back through loadout_next's tool result instead (reissued at once).
    if ("inline" in n && n.inline) {
      for (const w of run.awaiting_start ?? []) w.handed = 0; // loadout_next's hand-out is then the first
      await saveRun(s.project_dir, run);
      return "[loadout] Next: call loadout_next for the launch. Do not read the brief file yourself; the subagent reads it.";
    }
    const out = n.status !== "running" ? { status: n.status, ...("report_path" in n ? { report_path: n.report_path } : {}) } : "instruction" in n ? { launch: n.launch, instruction: n.instruction } : undefined;
    return out && `[loadout] Next: ${JSON.stringify(out)}`;
  }

  // A bound phase's own Agent call ended (returned or failed) and the phase never reported: its agent is gone (Esc, or SubagentStop
  // did not fire). It is offered again, like a launch that never started; after 3 tries it is interrupted, as phaseStop does.
  private async endedUnreported(s: SessionState, run: Run, p: PhaseState): Promise<string | undefined> {
    if (p.status !== "running" || !p.agent_ids?.length) return undefined;
    if (p.attempts >= 3) {
      p.status = "interrupted";
      await this.ev(s.session_id, "phase", { run_id: run.run_id, phase: p.key, status: "interrupted" });
      await this.finish(s, run, "failed");
      return `[loadout] Phase ${p.key} ended ${p.attempts} times without reporting: run ${run.run_id} failed.`;
    }
    p.status = "pending";
    delete p.agent_ids;
    delete p.launch_tu;
    delete p.launched_at;
    await saveRun(s.project_dir, run);
    await this.ev(s.session_id, "phase", { run_id: run.run_id, phase: p.key, status: "ended_unreported" });
    return undefined;
  }

  // Per-phase cost: the Agent tool result carries the subagent's own token counts and model (checked in the recorded streams).
  private async recordUsage(s: SessionState, i: In, input: In | null): Promise<void> {
    if ((i.tool_name !== "Agent" && i.tool_name !== "Task") || blank(i.agent_id) || !s.run_id) return;
    const r = parseMaybeJson(i.tool_response) as { usage?: Record<string, unknown>; totalTokens?: unknown; resolvedModel?: unknown; totalDurationMs?: unknown } | null;
    if (!r || typeof r !== "object" || !r.usage) return;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
    const run = await loadRun(s.project_dir, s.run_id).catch(() => undefined);
    const hit = isPhaseCall(input);
    const p = run?.phases.find((x) => x.status === "running" && hit(x)) ?? run?.phases.find((x) => x.status !== "pending" && hit(x)); // the phase being run, not an earlier one with the same name
    if (!run || !p) return;
    const u = p.usage ?? { model: "", total: 0, input: 0, output: 0, cache_read: 0, cache_creation: 0, ms: 0, calls: 0 };
    p.usage = {
      model: typeof r.resolvedModel === "string" ? r.resolvedModel.slice(0, 60) : u.model,
      total: u.total + n(r.totalTokens), input: u.input + n(r.usage.input_tokens), output: u.output + n(r.usage.output_tokens),
      cache_read: u.cache_read + n(r.usage.cache_read_input_tokens), cache_creation: u.cache_creation + n(r.usage.cache_creation_input_tokens), ms: u.ms + n(r.totalDurationMs), calls: u.calls + 1,
    };
    await saveRun(s.project_dir, run);
    // The last phase reports its usage after the run has finished: refresh the end-of-run note.
    if (run.status === "completed" || run.status === "failed") await writeFileAtomic(join(runDir(s.project_dir, run.run_id), "summary.md"), renderReport(run)).catch((e) => log(`summary not refreshed: ${e}`));
    await this.ev(s.session_id, "phase", { run_id: run.run_id, phase: p.key, status: "usage", model: p.usage.model, total: n(r.totalTokens), output: n(r.usage.output_tokens) });
  }

  // S17: an Agent call that died with "model not found" marks that model unavailable; a phase that was running on it is put back
  // so the next loadout_next launches it on the next model down.
  private async modelFailure(s: SessionState, i: In, input: In | null): Promise<string | undefined> {
    if ((i.tool_name !== "Agent" && i.tool_name !== "Task") || blank(i.agent_id)) return undefined;
    const text = typeof i.tool_response === "string" ? i.tool_response : JSON.stringify(i.tool_response ?? "");
    // Only a call that ended in an API error: a long, ordinary result that merely quotes the message must not count.
    if (text.length > 1500 || !/terminated early|API error/i.test(text) || !isModelError(text)) return undefined;
    const run = s.run_id ? await loadRun(s.project_dir, s.run_id).catch(() => undefined) : undefined;
    const hit = isPhaseCall(input);
    const p = run?.phases.find((x) => x.status === "running" && hit(x));
    const model = typeof input?.model === "string" ? input.model : (p?.launch_model ?? p?.model);
    if (!model || model === "session") return undefined;
    await markUnavailable(this.home, this.fp, model, this.now());
    await this.ev(s.session_id, "error", { kind: "model_unavailable", model });
    if (run && p) {
      p.status = "pending";
      p.attempts = Math.max(0, p.attempts - 1); // a launch that never ran does not use up a retry
      delete p.launched_at;
      delete p.agent_ids; // its agent ended with the call: the relaunch must be allowed
      run.updated_at = new Date(this.now()).toISOString();
      await saveRun(s.project_dir, run);
      return `[loadout] The ${model} model is not available here. Phase ${p.key} was not run: call mcp__loadout__loadout_next and it will launch on the next model down.`;
    }
    return `[loadout] The ${model} model is not available here; loadout will use the next model down for later phases.`;
  }

  // FR-X1/X2: add-on calls are logged with whether loadout activated them, so misses can be found later.
  private async toolEvent(s: SessionState, i: In, input: In | null): Promise<void> {
    const t = String(i.tool_name ?? "");
    const name = t === "Skill" ? input?.skill ?? input?.name : t === "Agent" || t === "Task" ? input?.subagent_type : t.startsWith("mcp__") ? t : undefined;
    if (typeof name !== "string" || name === "loadout-scout" || t.startsWith("mcp__loadout__")) return;
    const own = name.startsWith("lo-");
    const planned = own || [...s.active.skills, ...(s.active.agents ?? [])].some((id) => id === name || id.split("/").pop() === name);
    await this.ev(s.session_id, "tool", { tool: t, name, loadout: own, planned });
  }

  // Evidence for strict test-first: a test command that starts with a runner and fails, after a test was written in this phase
  // (a fix phase may start from a test that already fails).
  private async markRed(s: SessionState, bound: { run: Run; phase: PhaseState }, cmd: string): Promise<void> {
    const p = bound.phase;
    if (p.red || !looksLikeTestRun(cmd, this.project_(s.project_dir).test_cmds) || !(p.wrote_test || p.kind === "fix")) return;
    p.red = true;
    await saveRun(s.project_dir, bound.run);
    await this.ev(s.session_id, "phase", { run_id: bound.run.run_id, phase: p.key, status: "red" });
  }

  private async phaseToolEvent(s: SessionState, bound: { run: Run; phase: PhaseState }, i: In, allowed: boolean): Promise<void> {
    if (/^(Edit|Write|MultiEdit|NotebookEdit|Bash)$/.test(String(i.tool_name))) await this.ev(s.session_id, "phase", { run_id: bound.run.run_id, phase: bound.phase.key, status: "tool", tool: String(i.tool_name), allowed });
  }

  // S5: a failing Bash command arrives as PostToolUseFailure, not PostToolUse. A failing test run is the evidence strict test-first waits for.
  hookPostToolFailure(i: In): Promise<Out> {
    return this.hook("_hook_post_tool_failure", i, async (s) => {
      if ((i.tool_name === "Agent" || i.tool_name === "Task") && !blank(i.agent_id) && s.run_id) {
        // A launch that failed (rejected, interrupted) never started: free it for the reissue.
        const run = await loadRun(s.project_dir, s.run_id).catch(() => undefined);
        const aw = run?.awaiting_start?.find((w) => w.tu && w.tu === blank(i.tool_use_id));
        if (run && aw?.sent !== undefined) {
          delete aw.sent;
          delete aw.tu;
          await saveRun(s.project_dir, run);
        }
        // A bound phase's own launch failed (matched by its tool_use_id, so a denied duplicate cannot reset it).
        const p = run?.phases.find((x) => x.launch_tu && x.launch_tu === blank(i.tool_use_id));
        if (run && p) await this.endedUnreported(s, run, p);
        return {};
      }
      if (i.tool_name !== "Bash" || i.is_interrupt === true || i.is_interrupt === "true") return {};
      const bound = await this.boundPhase(s, blank(i.agent_id));
      const cmd = (parseMaybeJson(i.tool_input) as { command?: unknown } | null)?.command;
      if (!bound || typeof cmd !== "string") return {};
      if (/^Exit code (126|127)\b/.test(String(i.error ?? ""))) return {}; // "command not found" is not a failing test
      await this.markRed(s, bound, cmd);
      return {};
    });
  }

  // §8.3 _hook_stop: the main session may not end its turn while a running run still has a phase ready (once).
  async hookStop(i: In): Promise<Out> {
    const out = await this.onStop(i);
    if (!this.devOn || i.hook_token !== this.token || "decision" in out) return out; // a blocked turn is not over
    const sid = blank(i.session_id);
    const row = await this.closeTurn(sid);
    return row?.routed ? { ...out, systemMessage: notice(row) } : out;
  }

  private onStop(i: In): Promise<Out> {
    return this.hook("_hook_stop", i, async (s) => {
      if (!s.run_id || i.stop_hook_active === true || i.stop_hook_active === "true") return {};
      const run = await loadRun(s.project_dir, s.run_id).catch(() => undefined);
      if (!run || run.session_id !== s.session_id || run.status !== "running" || this.now() - Date.parse(run.updated_at) > 30 * 60_000) return {};
      if (s.stop_blocked_turn === (s.turn ?? 0)) return {}; // once per turn, even if stop_hook_active is not understood
      const step = nextStep(run);
      // A phase handed out but never started (no subagent bound to it) is still ready: the turn would otherwise end with the run stalled.
      const unsent = step.status === "running" ? run.awaiting_start?.find((w) => step.waiting_on.includes(w.key))?.key : undefined;
      const p = step.status === "running" ? step.launch[0] : undefined;
      if (!p && !unsent) return {};
      const key = p?.key ?? unsent!;
      await this.ev(s.session_id, "guard", { reason: "stop with a phase ready", run_id: run.run_id, phase: key });
      s.stop_blocked_turn = s.turn ?? 0;
      return blockOut(p ? `Loadout run ${run.run_id} is not finished: phase ${key} is ready. Call loadout_next, or loadout_pause to stop here.` : `Loadout run ${run.run_id} is not finished: phase ${key} was handed out but not started: launch ${key}; call loadout_next for the entry, or loadout_pause to stop here.`);
    });
  }

  // Agent identity: phases launch one at a time, so the first subagent to start after loadout_next is that phase. Its agent_id then
  // appears on every tool call it makes (PreToolUse), which is what lets guards tell it from the user's own agents.
  hookSubagentStart(i: In): Promise<Out> {
    return this.hook("_hook_subagent_start", i, async (s) => {
      const id = blank(i.agent_id);
      const type = blank(i.agent_type);
      if (!id || !type || type === "loadout-scout" || !s.run_id) return {};
      const run = await loadRun(s.project_dir, s.run_id).catch(() => undefined);
      if (!run || run.session_id !== s.session_id) return {};
      const fresh = (key: string) => this.now() - (awaited(run, key)?.at ?? -Infinity) < 10 * 60_000;
      // The phase is the first subagent of its type (lo-phase-<kind>) to start after its launch: the main agent may also start an
      // installed phase agent by itself, and that one is not the phase.
      const p = run.phases.find((x) => x.status === "running" && fresh(x.key) && phaseAgentName(x.kind) === type);
      if (!p) {
        if (type === "general-purpose" && run.phases.some((x) => x.status === "running")) await this.ev(s.session_id, "phase", { run_id: run.run_id, status: "unbound_start", agent_type: type });
        return {};
      }
      p.agent_ids = [...(p.agent_ids ?? []), id].slice(-5); // an earlier id stays: a re-offered phase may still have a live agent
      const tu = awaited(run, p.key)?.tu;
      if (tu) p.launch_tu = tu;
      unawait(run, p.key);
      await saveRun(s.project_dir, run);
      await this.ev(s.session_id, "phase", { run_id: run.run_id, phase: p.key, status: "bound", agent_type: type });
      const { companions } = (await loadSettings(this.home)).settings;
      this.turns.get(s.session_id)?.subagents.push({ type, addons: [...p.skills, ...companions] });
      return companions.length ? contextOut("SubagentStart", `[loadout] The user asked for these companions in every worker; use them if you can: ${companions.join(", ")}.`) : {};
    });
  }

  // The phase a subagent call belongs to, if loadout launched that subagent.
  private async boundPhase(s: SessionState, agentId: string | undefined): Promise<{ run: Run; phase: PhaseState } | undefined> {
    if (!agentId || !s.run_id) return undefined;
    const run = await loadRun(s.project_dir, s.run_id).catch(() => undefined);
    const phase = run?.phases.find((x) => (x.agent_ids ?? []).includes(agentId));
    return run && phase ? { run, phase } : undefined;
  }

  hookSubagentStop(i: In): Promise<Out> {
    return this.hook("_hook_subagent_stop", i, async (s) => {
      if (typeof i.agent_type === "string" && PHASE_AGENT.test(i.agent_type)) {
        await this.charge(i, "workers");
        return this.phaseStop(s, i);
      }
      if (i.agent_type === "loadout-scout") await this.charge(i, "scout");
      if (i.agent_type !== "loadout-scout" || !s.pending_request) return {};
      if (this.requests.get(s.pending_request.id)?.submitted) return {};
      if (i.stop_hook_active !== true) return blockOut("call loadout_plan_submit with your plan before stopping");
      // An async scout that still has no plan gets no final post-tool, so fall back here.
      await this.applyFallback(s);
      return {};
    });
  }

  // A phase agent must report through phase_result: one block to remind it, then the phase is marked interrupted.
  private async phaseStop(s: SessionState, i: In): Promise<Out> {
    // By binding, not by name: several phases share one lo-phase-<kind>, and one the main agent started by itself is no phase.
    const bound = await this.boundPhase(s, blank(i.agent_id));
    const run = bound?.run;
    const p = bound?.phase;
    if (!run || !p || p.status !== "running") return {};
    if (i.stop_hook_active !== true && i.stop_hook_active !== "true") return blockOut(`call loadout_phase_result with run_id "${run.run_id}" and phase "${p.key}" before stopping`);
    p.status = "interrupted";
    await this.ev(s.session_id, "phase", { run_id: run.run_id, phase: p.key, status: "interrupted" });
    await this.finish(s, run, "failed");
    return {};
  }

  private async applyFallback(s: SessionState): Promise<Result> {
    const req = s.pending_request && this.requests.get(s.pending_request.id);
    return this.apply(s, req, fallbackPlan(req?.prompt ?? "", this.registry), true);
  }

  private async apply(s: SessionState, req: Req | undefined, plan0: IntentPlan, fallback: boolean): Promise<Result> {
    let plan = applyOverrides(plan0, req?.overrides, (id) => this.registry.items.get(id)?.type === "mode");
    // Split gate: small multi-phase work stays on the main thread unless `+split` asks for a run. Low confidence never runs anyway.
    // A run profile (+strict, +spec) or a phase model (+model:<kind>=) asks for run behaviour, so it implies +split.
    const ov = req?.overrides;
    const split = !!ov?.split || ov?.profile === "strict" || ov?.profile === "spec" || Object.keys(ov?.models ?? {}).length > 0;
    // A new binary over an older install (no `loadout install`) has no lo-phase agents: every launch would fail "agent type not found".
    const noAgents = plan.phases.length >= 2 && plan.phases.some((p) => !existsSync(join(this.claude, "agents", `${phaseAgentName(p.kind)}.md`)));
    const collapse = plan.confidence >= 0.5 && plan.phases.length >= 2 && (noAgents || (!split && splitScore(plan) < SPLIT_MIN));
    let cut: string[] = [];
    if (collapse) {
      const before = plan.phases.flatMap((p) => p.items);
      plan = collapsePlan(plan, this.registry, [...(req?.overrides?.force ?? []), ...(req?.overrides?.pins ?? [])]);
      cut = [...new Set(before.filter((id) => !plan.phases[0]!.items.includes(id)))].map((id) => id.split("/").pop()!);
    }
    const x = expandPlan(plan, this.registry);
    const left = cut.length ? `; left out: ${cut.join(", ")}` : "";
    if (collapse) x.warnings.push(noAgents ? `kept in one thread: phase agents missing: run loadout install${left}` : `kept in one thread: splitting would cost more than it saves${left} (add +split to run it in phases)`);
    // Slice 10: a medium plan with enough confidence becomes a run; its phases run as subagents (big waits for the checkpoint).
    const runMode = (x.tier === "medium" || x.tier === "big") && plan.phases.length >= 2 && !x.lowConfidence;
    const prof = runMode ? chooseProfile({ forced: req?.overrides?.profile, risk: plan.risk }) : undefined;
    if (runMode) {
      x.skills = [...new Set(plan.phases.flatMap((p) => [...phaseSkills(p.items, this.registry), ...(prof ? piecesFor(prof.profile, p.kind, this.registry) : [])]).concat(prof ? piecesFor(prof.profile, "fix", this.registry) : []))];
      x.warnings = x.warnings.filter((w) => !w.startsWith("tier ") && !w.includes("agents activated"));
      x.agents = [];
    }
    // MCP servers (proxy delivery over stdio) are session-wide: the union over the plan's phases, at most 3.
    const wantMcp = x.lowConfidence ? [] : [...new Set((runMode ? plan.phases : plan.phases.slice(0, 1)).flatMap((p) => p.items).filter((id) => this.registry.items.get(id)?.type === "mcp"))];
    const room = Math.max(0, MAX_ACTIVE_MCP - (s.active.mcp ?? []).filter((id) => !wantMcp.includes(id)).length);
    const mcpIds = wantMcp.filter((id) => proxyable(mcpOf(this.registry.items.get(id)))).slice(0, Math.min(3, room));
    for (const id of wantMcp) if (!mcpIds.includes(id) && proxyable(mcpOf(this.registry.items.get(id)))) x.warnings.push(`MCP server limit (3 per plan, 4 active): ${id.split("/").pop()} left out`);
    for (const id of wantMcp) if (!proxyable(mcpOf(this.registry.items.get(id)))) x.warnings.push(`${id.split("/").pop()}: this MCP delivery is not supported yet`);
    const blocked = await this.blocked([...x.skills, ...x.agents, ...x.modes, ...mcpIds], s.project_dir);
    const mcp = mcpIds.filter((id) => !blocked.has(id));
    if (blocked.size) {
      x.skills = x.skills.filter((i) => !blocked.has(i));
      x.agents = x.agents.filter((i) => !blocked.has(i));
      x.modes = x.modes.filter((i) => !blocked.has(i));
      x.warnings.push(...[...blocked].map(([id, why]) => `setup needed: ${id.split("/").pop()}: ${why}`));
    }
    // K2/K3: with a lock, only items whose library content still matches it are activated.
    // Read per plan, so a `loadout registry build` while the gateway runs takes effect on the next plan.
    const checked = await verifyItems([...x.skills, ...x.agents, ...x.modes], this.registry, (await readLockState(this.home)).lock, this.home);
    const okIds = new Set(checked.ok);
    x.skills = x.skills.filter((i) => okIds.has(i));
    x.agents = x.agents.filter((i) => okIds.has(i));
    x.modes = x.modes.filter((i) => okIds.has(i));
    x.warnings.push(...checked.bad.map((b) => `integrity: ${b.id} (${b.reason})`));
    const skills = await activateSkills(x.skills, this.ctx(s.session_id), await this.cardDirs(x.skills));
    const agents = await activateAgents(x.agents, this.ctx(s.session_id));
    const modes = await modeTexts(x.modes, this.registry, this.home);
    if (!runMode && req?.overrides?.profile) x.warnings.push(`+${req.overrides.profile}: profiles apply to runs of two or more phases`);
    let run: Run | undefined;
    if (runMode) {
      const { settings, warning: cfgWarn } = await loadSettings(this.home);
      if (cfgWarn) x.warnings.push(cfgWarn);
      try {
        const old = s.run_id ? await loadRun(s.project_dir, s.run_id).catch(() => undefined) : undefined;
        const r = buildRun(plan, { sid: s.session_id, planId: "", reg: this.registry, now: this.now(), turn: s.turn ?? 0, tier: x.tier as "medium" | "big", fast: req?.overrides?.fast, settings, models: req?.overrides?.models, profile: prof, request: req?.prompt });
        const have = new Set(skills.map((k) => k.id));
        const lost: string[] = [];
        for (const p of r.phases) p.skills = p.skills.filter((k) => (have.has(k) ? true : (lost.push(k), false)));
        if (prof) r.fix_skills = piecesFor(prof.profile, "fix", this.registry).filter((k) => have.has(k));
        if (lost.length) x.warnings.push(`profile ${prof?.profile}: ${[...new Set(lost)].map((k) => k.split("/").pop()).join(", ")} not available`);
        await saveRun(s.project_dir, r);
        // one run per session: a new plan replaces the old one, which is cancelled only once the new one is saved
        if (old && ["running", "phase1", "awaiting_checkpoint", "paused"].includes(old.status)) await this.finish(s, old, "cancelled");
        run = r;
        s.run_id = r.run_id;
      } catch (e) {
        log(`run not created: ${e instanceof Error ? e.message : e}`);
        x.warnings.push("run could not be created; continuing without phases");
      }
    }
    const warnings = fallback ? ["keyword fallback applied", ...x.warnings] : x.warnings;
    const result: Result = {
      api_version: 1, plan_id: newId("pl"), tier: x.tier,
      applied: { phase: plan.phases[0]?.key ?? "p1", skills, agents, modes: modes.map((k) => k.id), mcp },
      staged_phases: plan.phases.slice(1).map((p) => p.key), warnings,
    };
    if (run) {
      run.plan_id = result.plan_id;
      await saveRun(s.project_dir, run);
      await this.ev(s.session_id, "run", { run_id: run.run_id, phases: run.phases.map((p) => `${p.key}:${p.kind}:${p.model}`) });
    }
    if (req) req.submitted = result;
    await this.ev(s.session_id, fallback ? "fallback" : "plan", { plan_id: result.plan_id, tier: x.tier, confidence: plan.confidence, items: plan.phases[0]?.items ?? [] });
    await this.ev(s.session_id, "activate", { plan_id: result.plan_id, skills: skills.map((k) => k.id), agents: agents.map((k) => k.id), modes: modes.map((k) => k.id) });
    s.current_plan_id = result.plan_id;
    s.active.mcp = [...new Set([...(s.active.mcp ?? []), ...mcp])];
    this.warm(s.project_dir, mcp);
    // A confident plan replaces the skill set (pins and +forced items are already in it); a low-confidence one keeps what is there.
    const keep = new Set(skills.map((k) => k.id));
    const keepAgents = new Set(agents.map((k) => k.id));
    const stale = x.lowConfidence ? [] : [...s.active.skills.filter((id) => !keep.has(id)), ...(s.active.agents ?? []).filter((id) => !keepAgents.has(id))];
    if (stale.length) {
      await releaseSkills(this.ctx(s.session_id), stale);
      await this.ev(s.session_id, "deactivate", { plan_id: result.plan_id, skills: stale });
    }
    s.active.skills = x.lowConfidence ? [...new Set([...s.active.skills, ...keep])] : [...keep];
    s.active.agents = x.lowConfidence ? [...new Set([...(s.active.agents ?? []), ...keepAgents])] : [...keepAgents];
    const off = Object.entries(plan.modes ?? {}).filter(([, v]) => v === "off").map(([k]) => k);
    s.active.modes = [...new Set([...(s.active.modes ?? []), ...modes.map((k) => k.id)])].filter((k) => !off.includes(k));
    s.needs_scout = false;
    if (s.pending_request) s.pending_request.scout_running = false;
    // For /loadout-why. Only registry data and the gateway's own words are kept: the scout's free-text reasons never go back to the model (FR-S1).
    const clean = (r: unknown) => String(r ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 80);
    const requested = new Set([...x.skills, ...x.agents, ...x.modes, ...mcp]); // what survived the checks and was handed to the activators
    const got = new Set([...skills, ...agents].map((k) => k.id).concat(modes.map((k) => k.id), mcp));
    const planned = [...(plan.phases[0]?.items ?? []), ...Object.entries(plan.modes ?? {}).filter(([, v]) => v === "on").map(([k]) => k)];
    const lowConf = x.lowConfidence;
    s.last_plan = {
      plan_id: result.plan_id, tier: x.tier, confidence: plan.confidence, fallback, low_confidence: lowConf,
      applied: [...got].map((id) => ({ id, reason: clean(this.registry.items.get(id)?.summary) })),
      dropped: [...new Set(planned)].filter((id) => !got.has(id)).map((id) => ({
        id,
        why: lowConf ? "low confidence in the plan"
          : !this.registry.items.has(id) ? "not in the registry"
          : blocked.get(id) ?? checked.bad.find((b) => b.id === id)?.reason ?? (requested.has(id) ? "could not be activated (see the gateway log)" : "over the per-plan cap or not the right type"),
      })),
      warnings: warnings.map(clean),
    };
    s.pending_summary = activationSummary({ planId: result.plan_id, tier: x.tier, skills: run ? (run.tier === "big" ? skills.filter((k) => run.phases[0]?.skills.includes(k.id)) : []) : skills, agents, modes, mcp: mcp.map((id) => ({ id, name: this.registry.items.get(id)?.name ?? id })), lowConfidence: x.lowConfidence || !(skills.length + agents.length + modes.length + mcp.length + (run ? 1 : 0)), fallback, warnings: x.warnings, ...(run ? { run: { id: run.run_id, flow: run.phases.map((p) => `${p.key} ${p.kind}`).join(" → "), ...(run.tier === "big" ? { big: run.status === "phase1" ? { phase: run.phases[0]!.kind, file: run.phases[0]!.handoff.path, sections: run.phases[0]!.handoff.required_sections } : { phase: "", file: "", sections: [] } } : {}) } } : {}) });
    return result;
  }

  // Scout tools: guard rule 2 already denied non-scout callers; here the request must be pending for the bound session.
  private async scoutReq(id: unknown): Promise<Err | { req: Req; s: SessionState }> {
    const req = typeof id === "string" ? this.requests.get(id) : undefined;
    if (!req) return err("LO-102", "unknown request");
    if (this.now() - req.createdAt > TTL) return err("LO-103", "request expired");
    const s = await loadSession(this.home, req.sid, this.project, process.pid);
    if (req.sid !== this.sid || s.pending_request?.id !== id) return err("LO-102", "request is not pending for this session");
    return { req, s };
  }

  private tool<T extends Out>(name: string, fn: () => Promise<T | Err>): Promise<T | Err> {
    return this.serial(async () => {
      try {
        return await fn();
      } catch (e) {
        if (e instanceof LoadoutError && /^LO-(201|202|203)$/.test(e.code)) return err(e.code, e.message.replace(/^LO-\d+ \w+: /, ""));
        log(`LO-900 ${name}: ${e instanceof Error ? e.message : e}`);
        return err("LO-900", "internal error");
      }
    });
  }

  // The plan note is in the prompt before the main model's first turn. Any failure (no claude, timeout, an invalid plan)
  // leaves the request pending: the scout subagent runs as before.
  private async scoutInline(i: In, l: { id: string; input: object; texts: (string | undefined)[] }): Promise<Out> {
    const t0 = this.now();
    const found = await this.runScout(l.input);
    const v = "value" in found ? validatePlan(found.value, this.registry) : undefined;
    return this.hook("_hook_prompt", i, async (s) => {
      await this.ev(s.session_id, "scout", { inline: true, ok: !!v?.ok, ms: this.now() - t0, ...("costUsd" in found ? { cost_usd: found.costUsd } : { why: found.why }) });
      const req = this.requests.get(l.id);
      if (!req || s.pending_request?.id !== l.id) return this.promptOut(l.texts); // a newer prompt took over
      if (!v?.ok) return this.promptOut([...l.texts, routingInstruction(l.id)]);
      await this.apply(s, req, v.plan, false);
      return this.promptOut([...l.texts, (await this.summaryWithLaunch(s, true)) || routingInstruction(l.id)]);
    }).then((o) => (Object.keys(o).length ? o : this.promptOut(l.texts)));
  }

  scoutContext(i: { request_id: unknown }) {
    return this.tool("loadout_scout_context", async () => {
      const r = await this.scoutReq(i.request_id);
      if ("error" in r) return r;
      return this.scoutInput(r.s, r.req, i.request_id);
    });
  }

  private async scoutInput(s: SessionState, req: Req, id: unknown) {
      const r = { s, req };
      const dir = r.s.project_dir;
      return {
        api_version: 1,
        request: { id, prompt: r.req.prompt, mode: "new", replan: null },
        project: { ...this.project_(dir), cwd_basename: basename(dir) },
        active: { items: r.s.active.skills, modes: Object.fromEntries((r.s.active.modes ?? []).map((m) => [m, "on"])) },
        overrides: { force: r.req.overrides?.force ?? [], suppress: r.req.overrides?.suppress ?? [], profile: r.req.overrides?.profile ?? null, fast: r.req.overrides?.fast ?? false, models: r.req.overrides?.models ?? {}, ...(r.req.overrides?.mode2 ? { mode2: r.req.overrides.mode2 } : {}) },
        constraints: {
          max_domain_skills_per_phase: 3,
          tiers: "small=1 phase; medium=2; big=3+ or >=2 of {architecture,bughunt,report}",
          phase_kinds: PHASE_KINDS, risks: RISKS,
        },
        setup: { unmet: Object.fromEntries(await this.blocked([...this.registry.items.values()].filter((i) => i.requires || i.trust === "community" || !i.platforms.includes(this.platform)).map((i) => i.id), dir)) },
        // an item the lock records with no library content can never activate, so the scout should not spend a pick on it
        index: await this.routable(dir),
      };
  }

  private async routable(dir: string) {
    const { lock } = await readLockState(this.home);
    const controls = await readControls(this.home);
    const keep = await Promise.all(this.registry.index.map(async (e) => {
      const it = this.registry.items.get(e[0]);
      if (it && (!selected(controls, it) || !inProject(it.id, dir))) return false;
      if (lock?.items[e[0]]?.sha256 !== null) return true;
      const item = this.registry.items.get(e[0])!;
      return runsInline(item, itemSource(this.home, item)!);
    }));
    return this.registry.index.filter((_, n) => keep[n]);
  }

  planSubmit(i: { request_id: unknown; plan: unknown }) {
    return this.tool("loadout_plan_submit", async () => {
      const r = await this.scoutReq(i.request_id);
      if ("error" in r) return r;
      if (r.req.submitted) return err("LO-104", "plan already submitted", r.req.submitted);
      const v = validatePlan(parseMaybeJson(i.plan), this.registry);
      if (!v.ok) {
        r.req.invalid = (r.req.invalid ?? 0) + 1;
        if (r.req.invalid < 2) return err("LO-101", "invalid plan", v.details);
      }
      const result = await this.apply(r.s, r.req, v.ok ? v.plan : fallbackPlan(r.req.prompt, this.registry), !v.ok);
      await saveSession(this.home, r.s);
      return result;
    });
  }

  private async runOf(runId: unknown): Promise<{ s: SessionState; run: Run } | Err> {
    const s = this.sid ? await loadSession(this.home, this.sid, this.project, process.pid) : undefined;
    if (!s) return err("LO-201", "no session");
    const run = await loadRun(s.project_dir, runId);
    if (run.session_id !== s.session_id) return err("LO-201", "this run belongs to another session");
    return { s, run };
  }

  private async finish(s: SessionState, run: Run, status: "completed" | "failed" | "cancelled"): Promise<void> {
    run.status = status;
    run.updated_at = new Date(this.now()).toISOString();
    await saveRun(s.project_dir, run);
    if (status !== "cancelled") await writeFileAtomic(join(runDir(s.project_dir, run.run_id), "summary.md"), renderReport(run)).catch((e) => log(`summary not written: ${e}`));
    await releaseRun(this.ctx(s.session_id), run.run_id).catch((e) => log(`release run ${run.run_id}: ${e}`));
    await this.ev(s.session_id, "run", { run_id: run.run_id, status });
  }

  private async cardDirs(ids: string[]): Promise<Record<string, string>> {
    const ready = Object.keys(await this.cardsFor(ids)).filter((id) => existsSync(join(cardDir(this.home, id), "SKILL.md")));
    return Object.fromEntries(ready.map((id) => [id, cardDir(this.home, id)]));
  }

  private async cardsFor(ids: string[]) {
    const out: Record<string, NonNullable<Awaited<ReturnType<typeof readyCard>>>> = {};
    for (const id of ids) {
      const item = this.registry.items.get(id);
      const c = item && (await readyCard(this.home, item));
      if (c) out[id] = c;
    }
    return out;
  }

  // Writes the phase's brief next to its handoff (with the input handoffs' text) and returns the launch entry without it.
  // `inline`: the file could not be written, so the prompt carries the brief itself.
  private async launchWithBrief(s: SessionState, run: Run, p: PhaseState) {
    const ins = inputsOf(run, p);
    const texts = await Promise.all(ins.map((f) => readFile(join(s.project_dir, f), "utf8").catch(() => undefined)));
    const cards = Object.fromEntries(Object.entries(await this.cardsFor(p.skills)).map(([id, c]) => [id, c.text]));
    // DOGFOOD #36: phases get the session's modes too, whether loadout switched them on or a plugin of the same name is enabled.
    const plugins = await enabledPluginNames(this.claude, s.project_dir).catch(() => []);
    const modes = await modeTexts(phaseModeIds(p.kind, [...(s.active.modes ?? []), ...plugins], this.registry), this.registry, this.home);
    // DOGFOOD #74: one temp folder per run, the only place outside the project its phases may write.
    // shortcut: left to the OS to clean up; remove it at run end if temp folders pile up.
    if (!run.scratch || !existsSync(run.scratch)) {
      run.scratch = await mkdtemp(join(realpathSync.native(tmpdir()), `loadout-${run.run_id}-`)).catch(() => undefined);
      await saveRun(s.project_dir, run);
    }
    const { brief, ...spec } = launchSpec(run, p, { claudeDir: this.claude, inputs: Object.fromEntries(ins.map((f, n) => [f, texts[n]])), cards, modes });
    const file = join(s.project_dir, briefPath(run, p));
    try {
      await mkdir(runDir(s.project_dir, run.run_id), { recursive: true });
      await writeFileAtomic(file, `${brief}\n`);
      return { entry: { ...spec, agent: { ...spec.agent, prompt: spec.agent.prompt.replace(briefPath(run, p), () => file) } }, inline: false }; // an absolute path: the subagent's folder is not guaranteed
    } catch (e) {
      log(`brief not written, sending it in the prompt: ${e instanceof Error ? e.message : e}`);
      return { entry: { ...spec, agent: { ...spec.agent, prompt: brief } }, inline: true };
    }
  }

  async nextRun(i: { run_id: unknown }) {
    return this.tool("loadout_next", async () => {
      const r = await this.runOf(i.run_id);
      if ("error" in r) return r;
      const n = await this.nextOf(r.s, r.run);
      if (!("inline" in n)) return n;
      const { inline: _, ...out } = n;
      return out;
    });
  }

  // loadout_next's body, outside the chain so the PostToolUse hook (already in it) can run it. `returned`: the phase whose Agent call
  // just came back; if it never started, it is reissued at once.
  private async nextOf(s: SessionState, run: Run, returned?: string) {
    if (run.status === "paused") return err("LO-201", "the run is paused: call loadout_resume to continue");
    if (run.status === "phase1" || run.status === "awaiting_checkpoint") return err("LO-201", run.status === "phase1" ? "phase 1 runs in the main session: finish it, then call loadout_checkpoint" : "the plan awaits the user's decision: call loadout_checkpoint, ask the user, then loadout_run_decide");
    let step = nextStep(run);
    // A phase was handed out but no subagent has started for it: give the same entry back while it is not started (found with a weaker
    // main model that read loadout_next as "start the phase"). Hand-outs are counted: a launch that keeps failing (an agent type that
    // is not installed) ends the run instead of looping. They do not spend retries (attempts): the phase never ran.
    const back = returned ? awaited(run, returned) : undefined;
    if (back) {
      delete back.sent; // its Agent call came back unstarted: the reissue may be launched
      delete back.tu;
    }
    const unstarted = step.status === "running" ? run.phases.filter((x) => step.status === "running" && step.waiting_on.includes(x.key) && awaited(run, x.key)) : [];
    let missed = unstarted.filter((x) => !inFlight(awaited(run, x.key), this.now()));
    // Their Agent calls are still out (sent with this loadout_next, or just before): wait for them to start or come back.
    if (unstarted.length && !missed.length && step.status === "running") return { api_version: 1, run_id: run.run_id, status: "running", launch: [], parallel: false, waiting_on: unstarted.map((x) => x.key), remaining: step.remaining, round: run.fix_loop?.round ?? 0 };
    const dead = missed.filter((x) => (awaited(run, x.key)!.handed ?? 1) >= MAX_HANDOUTS);
    for (const x of dead) {
      x.status = "failed";
      x.missing = [`never started after ${awaited(run, x.key)!.handed} launches: check that the ${phaseAgentName(x.kind)} agent is installed (run loadout install)`];
      unawait(run, x.key);
      await this.ev(s.session_id, "phase", { run_id: run.run_id, phase: x.key, status: "failed", reason: "never started" });
    }
    if (dead.length) {
      missed = missed.filter((x) => !dead.includes(x));
      step = nextStep(run);
    }
    if (step.status !== "running") {
      if (run.status === "running") await this.finish(s, run, step.status);
      else await releaseRun(this.ctx(s.session_id), run.run_id).catch(() => {});
      return { api_version: 1, run_id: run.run_id, ...step, ...(existsSync(join(s.project_dir, ".loadout", "runs", run.run_id, "summary.md")) ? { report_path: `.loadout/runs/${run.run_id}/summary.md` } : {}), unresolved: run.unresolved ?? [] };
    }
    if (missed.length) {
      let first = true;
      let again = false;
      for (const x of missed) {
        const w = awaited(run, x.key)!;
        first &&= w.handed === 0; // the hook handover only told the main agent to call loadout_next: this is the first hand-out
        again ||= w.handed !== 0 && (x.key === returned || this.now() - w.at > 15_000); // seconds after a launch it may still be starting
        w.handed = (w.handed ?? 1) + 1;
      }
      run.updated_at = new Date(this.now()).toISOString();
      const briefs = [];
      for (const x of missed) briefs.push(await this.launchWithBrief(s, run, x));
      await saveRun(s.project_dir, run);
      for (const x of missed) await this.ev(s.session_id, "phase", { run_id: run.run_id, phase: x.key, status: "reissued" });
      const keys = missed.map((x) => x.key);
      return { api_version: 1, run_id: run.run_id, status: "running", launch: briefs.map((b) => b.entry), parallel: keys.length > 1, waiting_on: step.waiting_on.filter((k) => !keys.includes(k)), remaining: step.remaining, round: run.fix_loop?.round ?? 0, instruction: LAUNCH_NOW(keys, !first && again), inline: briefs.some((b) => b.inline) };
    }
    const stale = step.waiting_on.length ? run.phases.find((x) => x.status === "running" && !x.agent_ids?.length && x.attempts < 3 && this.now() - Date.parse(x.launched_at ?? "") > 10 * 60_000) : undefined;
    let ps = step.launch.length ? step.launch : stale ? [stale] : []; // a launch that never happened (no agent bound) is offered again after 10 minutes
    if (!ps.length) return { api_version: 1, run_id: run.run_id, status: "running", launch: [], parallel: false, waiting_on: step.waiting_on, remaining: step.remaining, round: run.fix_loop?.round ?? 0 };
    // A pair whose servers do not fit the four slots together runs one at a time.
    if (ps.length > 1 && new Set(ps.flatMap((p) => p.mcp ?? [])).size > MAX_ACTIVE_MCP) ps = [ps[0]!];
    const left = step.remaining.concat(step.launch.map((p) => p.key)).filter((k, n, a) => a.indexOf(k) === n && !ps.some((p) => p.key === k));
    for (const p of ps) {
      // A model marked unavailable (S17) is replaced by the next one down at launch time.
      // The planned model stays in p.model; what runs is p.launch_model, worked out again at every launch.
      const av = await availableModel(this.home, this.fp, p.model, this.now());
      p.launch_model = av.model;
      if (av.changed) p.model_note = `${p.model} is unavailable here; using ${av.model}`;
      else delete p.model_note;
      p.status = "running";
      delete p.red; // a relaunch starts without evidence
      delete p.test_first_blocks;
      unawait(run, p.key);
      (run.awaiting_start ??= []).push({ key: p.key, at: this.now(), handed: 1 }); // the subagent of its type that starts next is this phase
      p.attempts++;
      p.launched_at = new Date(this.now()).toISOString();
      run.updated_at = p.launched_at;
    }
    const briefs = [];
    for (const p of ps) briefs.push(await this.launchWithBrief(s, run, p)); // before the phases are saved as running: a failure here must not leave them stuck
    // The phases' servers join the session's active ones so their calls work. Four at most: those this run's earlier phases
    // brought in make room, ones the session holds for other reasons stay.
    const cur = s.active.mcp ?? [];
    const needed = [...new Set(run.phases.filter((p) => p.status === "running").flatMap((p) => p.mcp ?? []))];
    const spent = new Set(run.phases.flatMap((p) => p.mcp ?? []).filter((id) => !needed.includes(id)));
    const missing = needed.filter((id) => !cur.includes(id));
    const evict = cur.filter((id) => spent.has(id)).slice(0, Math.max(0, cur.length + missing.length - MAX_ACTIVE_MCP));
    const kept = cur.filter((id) => !evict.includes(id));
    const add = missing.slice(0, Math.max(0, MAX_ACTIVE_MCP - kept.length));
    if (add.length) {
      s.active.mcp = [...kept, ...add];
      await saveSession(this.home, s);
      this.warm(s.project_dir, add);
    }
    await saveRun(s.project_dir, run);
    for (const p of ps) await this.ev(s.session_id, "phase", { run_id: run.run_id, phase: p.key, status: "running", model: p.model });
    const keys = ps.map((p) => p.key);
    const notes = ps.flatMap((p) => p.model_note ?? []);
    return { api_version: 1, run_id: run.run_id, status: "running", launch: briefs.map((b) => b.entry), parallel: ps.length > 1, waiting_on: [], remaining: left, round: run.fix_loop?.round ?? 0, instruction: LAUNCH_NOW(keys, false), ...(notes.length ? { note: notes.join("; ") } : {}), inline: briefs.some((b) => b.inline) };
  }

  pauseRun(i: { run_id: unknown; reason?: unknown }) {
    return this.tool("loadout_pause", async () => {
      const r = await this.runOf(i.run_id);
      if ("error" in r) return r;
      const { s, run } = r;
      if (run.status !== "running" && run.status !== "phase1" && run.status !== "awaiting_checkpoint") return err("LO-201", `a ${run.status} run cannot be paused`);
      run.paused_from = run.status;
      run.status = "paused";
      run.updated_at = new Date(this.now()).toISOString();
      await saveRun(s.project_dir, run);
      await this.ev(s.session_id, "run", { run_id: run.run_id, status: "paused", reason: one(i.reason) });
      return { api_version: 1, run_id: run.run_id, status: "paused" };
    });
  }

  async resumeRun(i: { run_id: unknown }) {
    const done = await this.tool("loadout_resume", async () => {
      const r = await this.runOf(i.run_id);
      if ("error" in r) return r;
      const { s, run } = r;
      if (run.status !== "paused") return err("LO-201", "this run is not paused");
      run.status = run.paused_from ?? "running";
      delete run.paused_from;
      run.updated_at = new Date(this.now()).toISOString();
      await saveRun(s.project_dir, run);
      await this.ev(s.session_id, "run", { run_id: run.run_id, status: run.status, resumed: true });
      const hint = { phase1: "finish phase 1, then call loadout_checkpoint", awaiting_checkpoint: "call loadout_checkpoint and ask the user", running: "call loadout_next" }[run.status as "phase1" | "awaiting_checkpoint" | "running"];
      return { api_version: 1, run_id: run.run_id, status: run.status, next_for_main: hint };
    });
    // Resume returns what loadout_next would (§8.4.10).
    return "error" in done || done.status !== "running" ? done : this.nextRun(i);
  }

  private async approve(s: SessionState, run: Run, auto = false): Promise<void> {
    run.status = "running";
    run.updated_at = new Date(this.now()).toISOString();
    await saveRun(s.project_dir, run);
    await this.ev(s.session_id, "run", { run_id: run.run_id, status: "running", approved: true, ...(auto ? { auto: true } : {}) });
  }

  // Write-risk MCP servers the run's phases name: what the card shows and what approve_write may cover.
  private writeServers(run: Run): string[] {
    return [...new Set(run.phases.flatMap((p) => p.mcp ?? []))].filter((id) => mcpOf(this.registry.items.get(id))?.risk === "write");
  }

  async checkpoint(i: { run_id: unknown }) {
    const done = await this.tool("loadout_checkpoint", async () => {
      const r = await this.runOf(i.run_id);
      if ("error" in r) return r;
      const { s, run } = r;
      if (run.tier !== "big" || (run.status !== "phase1" && run.status !== "awaiting_checkpoint")) return err("LO-201", "this run is not waiting for a checkpoint");
      const p1 = run.phases[0];
      if (run.status === "phase1" && p1) {
        const missing = await fixedGate(s.project_dir, p1, { status: "success", handoff_path: p1.handoff.path });
        if (missing.length) return err("LO-202", "the phase 1 handoff is incomplete", { missing });
        p1.status = "done";
        run.status = "awaiting_checkpoint";
        run.updated_at = new Date(this.now()).toISOString();
        await saveRun(s.project_dir, run);
      }
      await this.ev(s.session_id, "run", { run_id: run.run_id, status: "awaiting_checkpoint" });
      // Unattended use (config checkpoint.mode): approve by itself, or write the card down and stop.
      const { settings: cfg, warning } = await loadSettings(this.home);
      const mode = this.headless ? cfg.headless.checkpoint : cfg.checkpoint.mode; // nobody can answer a question in headless mode
      const card = checkpointCard(run, this.writeServers(run), await this.costLine(run));
      const cardPath = `.loadout/runs/${run.run_id}/checkpoint.md`;
      const saved = await mkdir(runDir(s.project_dir, run.run_id), { recursive: true }).then(() => writeFileAtomic(join(s.project_dir, cardPath), `${card}\n`)).then(() => true, (e) => (log(`checkpoint.md not written: ${e}`), false));
      const note = warning ? { warning: `${warning}: checkpoint.mode fell back to ${mode}` } : {};
      // SIMPLIFY §9: a cap already hit stops even an always-proceed job; the run waits.
      const cap = await this.capped();
      if (cap.hit && mode === "auto_approve") return { api_version: 1, run_id: run.run_id, status: "awaiting_checkpoint", card_markdown: card, instruction: `${capLine(cap.spent, cap.cap)} The plan waits; call loadout_run_decide with approve once the cap allows it.` };
      if (mode === "auto_approve") {
        await this.approve(s, run, true);
        return { api_version: 1, run_id: run.run_id, status: "running", auto_approved: true, card_markdown: card, ...note };
      }
      if (mode === "stop") return { api_version: 1, run_id: run.run_id, status: "awaiting_checkpoint", card_markdown: card, ...(saved ? { card_path: cardPath } : {}), instruction: `Do not ask a question. Tell the user the plan waits for approval${saved ? ` in ${cardPath}` : " (shown above)"}, then end your turn. When they approve, call loadout_run_decide with approve.` };
      return { api_version: 1, run_id: run.run_id, status: "awaiting_checkpoint", card_markdown: card, ...note, question: QUESTION, phases: run.phases.map((p) => ({ key: p.key, kind: p.kind, runs_in: p.runs_in, model: p.model, effort: p.effort })) };
    });
    // An approved run answers with the launch itself: told only "call loadout_next", Opus did the phases' work itself (bench 2026-11-23).
    return "error" in done || done.status !== "running" ? done : { ...done, ...(await this.nextRun(i)) };
  }

  async runDecide(i: Record<string, unknown>) {
    // approve_write: asked here, outside the queue, and only about write servers on the run's card.
    if (i.decision === "approve" && Array.isArray(i.approve_write) && !this.headless) {
      const r = await this.runOf(i.run_id).catch(() => undefined);
      if (r && !("error" in r) && r.run.status === "awaiting_checkpoint") {
        const ids = this.writeServers(r.run).filter((id) => (i.approve_write as unknown[]).map(String).includes(id));
        if (ids.length) await this.allowWrites(ids);
      }
    }
    const done = await this.tool("loadout_run_decide", async () => {
      const r = await this.runOf(i.run_id);
      if ("error" in r) return r;
      const { s, run } = r;
      const decision = String(i.decision);
      const did = typeof i.decision_id === "string" ? i.decision_id.slice(0, 64) : undefined;
      if (did && run.last_decision === did) return { api_version: 1, status: run.status, repeated: true }; // the same decision is not applied twice
      if (decision === "cancel" && (run.status === "phase1" || run.status === "paused")) {
        await this.finish(s, run, "cancelled");
        return { api_version: 1, status: "cancelled" };
      }
      if (run.status !== "awaiting_checkpoint") return err("LO-201", "this run is not awaiting a decision");
      const cap = decision === "approve" ? await this.capped() : undefined;
      if (cap?.hit) return err("LO-201", `the monthly spend cap is reached ($${cap.spent.toFixed(2)} of $${cap.cap}): the plan waits until the user raises or ignores the cap`);
      const now = new Date(this.now()).toISOString();
      if (did) run.last_decision = did;
      if (decision === "cancel") {
        await this.finish(s, run, "cancelled");
        return { api_version: 1, status: "cancelled" };
      }
      if (decision === "drop") {
        const drop = new Set(Array.isArray(i.drop) ? i.drop.map(String) : []);
        const bad = run.phases.filter((p) => drop.has(p.key) && p.status !== "pending");
        if (bad.length || ![...drop].every((k) => run.phases.some((p) => p.key === k))) return err("LO-201", "only pending phases of this run can be dropped");
        const kept = run.phases.filter((p) => !drop.has(p.key));
        const orphan = kept.filter((p) => p.status === "pending" && p.depends_on.some((d) => drop.has(d)));
        if (orphan.length) return err("LO-201", `drop ${orphan.map((p) => p.key).join(", ")} too: they depend on what you are dropping`);
        if (!kept.some((p) => p.status === "pending")) return err("LO-201", "that would drop every remaining phase: cancel instead");
        run.phases = kept;
        for (const p of kept) if (p.parallel_group && kept.filter((q) => q.parallel_group === p.parallel_group).length < 2) delete p.parallel_group;
        run.updated_at = now;
        await saveRun(s.project_dir, run);
        return { api_version: 1, status: "awaiting_checkpoint", card_markdown: checkpointCard(run, this.writeServers(run), await this.costLine(run)), question: QUESTION };
      }
      if (decision === "edit") return err("LO-201", "edit is not available yet: drop phases, cancel, or send a new prompt");
      if (decision !== "approve") return err("LO-101", "decision must be approve, drop or cancel");
      await this.approve(s, run);
      return { api_version: 1, status: "running" };
    });
    return "error" in done || done.status !== "running" || i.decision !== "approve" ? done : { ...done, ...(await this.nextRun({ run_id: i.run_id })) };
  }

  private async writeFindings(s: SessionState, run: Run, p: PhaseState, findings: Finding[]): Promise<void> {
    const body = ["# Findings", "", ...(findings.length ? findings.map((f, n) => `${n + 1}. [${one(f.severity)}] ${one(f.file)}${f.line ? `:${Number(f.line) || 0}` : ""} ${one(f.title)}\n   repro: ${one(f.repro)}`) : ["None."])].join("\n");
    await mkdir(runDir(s.project_dir, run.run_id), { recursive: true });
    await writeFileAtomic(join(s.project_dir, p.handoff.path), body + "\n");
  }

  // A report file in the project: relative, .md, no `..`, not in .loadout or another dot folder, and inside once links are resolved
  // (writeFileAtomic writes through a link). Folders it needs are made only after the nearest existing one is found inside.
  private async reportFile(project: string, given: unknown): Promise<string | Err> {
    if (typeof given !== "string" || !given) return err("LO-101", "report_path must be a non-empty string");
    if (isAbsolute(given) || /^([\\/]|[A-Za-z]:)/.test(given)) return err("LO-101", "report_path must be relative to the project");
    const parts = given.split(/[\\/]/).filter((x) => x && x !== ".");
    if (parts.includes("..")) return err("LO-101", "report_path may not contain ..");
    if (parts.some((x) => x.startsWith("."))) return err("LO-101", "report_path may not be in .loadout or another dot folder");
    if (!/\.md$/i.test(given)) return err("LO-101", "report_path must be a .md file");
    const area = classify(parts.join("/"));
    if (area !== "docs") return err("LO-101", `report_path must be in the docs area a report phase may write, not ${area}`);
    const root = await realpath(project);
    const abs = resolve(root, given);
    let dir = dirname(abs);
    while (!existsSync(dir)) dir = dirname(dir);
    if (!inside(root, await realpath(dir)) || !inside(root, await realpath(abs).catch(() => abs))) return err("LO-203", "report_path is outside the project once links are resolved");
    await mkdir(dirname(abs), { recursive: true });
    return abs;
  }

  // §6.6: tests that failed, or a bug hunt with findings of medium severity or worse, start a fix round (3 at most).
  private async fixLoop(s: SessionState, run: Run, p: PhaseState, r: { status: string; summary: string; findings?: Finding[]; missing: string[] }): Promise<Out | undefined> {
    if (p.kind !== "tests" && p.kind !== "bughunt") return undefined;
    const settings = run.config ?? defaultSettings(); // frozen when the run was created
    const threshold = SEVERITY[settings.fix_loop.severity_threshold]!;
    const bad = !r.missing.length && p.read_only ? ((r.findings ?? []) as Finding[]).filter((f) => (SEVERITY[f.severity] ?? 0) >= threshold) : [];
    if (!(r.status === "failed" && p.kind === "tests") && !bad.length) return undefined; // F1: a failed bug hunt is a broken phase, not findings
    p.status = "done";
    delete p.missing;
    p.result = { status: r.status, summary: r.summary, ...(r.findings ? { findings: r.findings } : {}) };
    if (p.read_only && r.findings) await this.writeFindings(s, run, p, r.findings);
    const fl = (run.fix_loop ??= { round: 0, max_rounds: settings.fix_loop.max_rounds, escalate_after: settings.fix_loop.escalate_after });
    let fixKey: string | undefined;
    if (fl.round < fl.max_rounds) {
      fl.round++;
      let failureFile: string | undefined;
      if (r.status === "failed") {
        failureFile = `.loadout/runs/${run.run_id}/${p.key}-failure.md`;
        await mkdir(runDir(s.project_dir, run.run_id), { recursive: true });
        await writeFileAtomic(join(s.project_dir, failureFile), `# ${p.key} (${p.kind}) reported failed\n\n${r.summary || "(no summary)"}\n`);
      }
      fixKey = spawnFix(run, p, { round: fl.round, escalate: fl.round > fl.escalate_after, summary: r.summary, failureFile, settings, models: run.models }).fix.key;
    } else {
      const mine = (bad.length ? bad : [{ severity: "high", file: `(${p.kind} ${p.key})`, repro: r.summary || "reported failed" }]).map((f) => ({ severity: one(f.severity), file: one(f.file), ...(f.line ? { line: Number(f.line) || 0 } : {}), repro: one(f.repro), from: p.key }));
      const list = (run.unresolved ??= []);
      for (const f of mine) if (list.length < 20 && !list.some((u) => u.file === f.file && u.repro === f.repro)) list.push(f);
    }
    run.updated_at = new Date(this.now()).toISOString();
    await saveRun(s.project_dir, run);
    await this.ev(s.session_id, "gate", { run_id: run.run_id, phase: p.key, kind: p.kind, gate: "passed", fix_round: fl.round, capped: !fixKey });
    return { api_version: 1, accepted: true, gate: "passed", ...(fixKey ? { fix_round: fl.round, next_phase: fixKey } : { unresolved: run.unresolved?.length ?? 0 }), next_for_main: "loadout_next" };
  }

  // The question to the user (MCP elicitation, set by the server). undefined: this client cannot be asked.
  confirm: (message: string) => Promise<boolean | undefined> = async () => undefined;
  private asking = new Map<string, Promise<boolean | undefined>>();

  // §7.4 rule 8. One open question per server; it waits for the user outside the state queue, so no hook waits with it.
  // A yes is kept for the session. Headless runs cannot ask: config.yaml, read each time, is their only yes.
  private async allowWrites(servers: string[]): Promise<{ ok: boolean; why?: string }> {
    const sid = this.sid;
    if (!sid) return { ok: false, why: "no session" };
    const done = (await loadSession(this.home, sid, this.project, process.pid)).write_approved ?? [];
    const need = servers.filter((id) => !done.includes(id));
    if (!need.length) return { ok: true };
    if (this.headless) {
      const listed = (await loadSettings(this.home)).settings.headless.approve_write;
      return need.every((id) => listed.includes(id)) ? { ok: true } : { ok: false, why: `nobody can approve it in a headless run. The user can list ${need.join(", ")} under headless.approve_write in loadout's config.yaml` };
    }
    const key = `${sid}/${need.join()}`;
    let open = this.asking.get(key);
    if (!open) {
      open = this.confirm(`loadout: allow writes to ${need.join(", ")} for this session?`)
        .catch((e) => (log(`write question: ${e instanceof Error ? e.message : e}`), false))
        .then(async (yes) => {
          if (yes)
            await this.serial(async () => {
              const s = await loadSession(this.home, sid, this.project, process.pid);
              s.write_approved = [...new Set([...(s.write_approved ?? []), ...need])];
              await saveSession(this.home, s);
              for (const server of need) await this.ev(sid, "approve", { server, via: "ask" });
            });
          return yes;
        })
        .finally(() => this.asking.delete(key));
      this.asking.set(key, open);
    }
    const yes = await open;
    return yes ? { ok: true } : { ok: false, why: yes === false ? "the user did not approve writes to it" : "this Claude Code cannot ask the user: update it" };
  }

  private checking = new Set<string>(); // phases whose semantic check is running

  // The semantic check can take seconds, so it runs outside the state queue: validate and run the fixed gate, check, then finish.
  async phaseResult(i: Record<string, unknown>) {
    const first = (await this.phaseResultCore(i, undefined)) as { __semantic?: SemanticInput & { run_id: string; phase: string } };
    if (!first || !first.__semantic) return first;
    const { run_id, phase, ...input } = first.__semantic;
    const key = `${run_id}/${phase}`;
    if (this.checking.has(key)) return err("LO-201", "this phase is being checked already: wait for that answer");
    this.checking.add(key);
    try {
      const v = await this.semanticCheck(input).catch((e) => ({ why: `error: ${String(e).slice(0, 80)}` }));
      return await this.phaseResultCore(i, v && "ok" in v ? v : { why: (v as Unavailable | undefined)?.why ?? "no answer" });
    } finally {
      this.checking.delete(key);
    }
  }

  private phaseResultCore(i: Record<string, unknown>, sem: Verdict | Unavailable | undefined) {
    return this.tool("loadout_phase_result", async () => {
      const r = await this.runOf(i.run_id);
      if ("error" in r) return r;
      const { s, run } = r;
      const p = run.phases.find((x) => x.key === i.phase);
      if (!p || p.status !== "running") return err("LO-201", "that phase is not running");
      const status = String(i.status);
      if (!["success", "failed", "partial"].includes(status)) return err("LO-101", "status must be success, failed or partial");
      const findings = Array.isArray(i.findings) ? (i.findings as Finding[]).map((f) => (typeof f?.severity === "string" ? { ...f, severity: f.severity.toLowerCase() } : f)) : undefined; // models write "Medium"
      let handoff = typeof i.handoff_path === "string" ? i.handoff_path : undefined;
      // Claude Code refuses a subagent's Write to report-like .md files, so a report phase sends the text and loadout writes it.
      if (i.report_markdown !== undefined || i.report_path !== undefined) {
        if (p.kind !== "report") return err("LO-101", "report_markdown and report_path are for report phases only");
        if (typeof i.report_markdown !== "string" || i.report_markdown.length > 60_000) return err("LO-101", "report_markdown must be the report text, at most 60,000 characters");
        const file = i.report_path === undefined ? undefined : await this.reportFile(s.project_dir, i.report_path);
        if (typeof file === "object") return file;
        await mkdir(runDir(s.project_dir, run.run_id), { recursive: true });
        await writeFileAtomic(join(s.project_dir, p.handoff.path), i.report_markdown);
        if (file) await writeFileAtomic(file, i.report_markdown);
        handoff = p.handoff.path;
      }
      // DOGFOOD #39: a writing phase that did its work but leaves a choice to the user ("partial" with a handoff) is done, not failed.
      const partialDone = status === "partial" && !p.read_only;
      const missing = await fixedGate(s.project_dir, p, { status: partialDone ? "success" : status, handoff_path: handoff, findings });
      const summary = String(i.summary ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 1000);
      const looped = await this.fixLoop(s, run, p, { status, summary, findings, missing });
      if (looped) return looped;
      let gate: "passed" | "failed" = "passed";
      let semanticNote: string | undefined;
      if (!missing.length && status === "success" && needsSemantic(run.profile, p.kind) && run.config?.gates?.semantic !== false && !p.read_only) {
        if (sem === undefined) {
          const text = await readFile(join(s.project_dir, p.handoff.path), "utf8").catch(() => "");
          if (!text) await this.ev(s.session_id, "gate", { run_id: run.run_id, phase: p.key, kind: p.kind, semantic: "unavailable", why: "handoff empty or unreadable" });
          if (text) return { __semantic: { run_id: run.run_id, phase: p.key, kind: p.kind, goal: p.goal, criteria: CRITERIA[p.kind]!, handoff: text.length > 20_000 ? `${text.slice(0, 12_000)}\n[... ${text.length - 20_000} characters left out ...]\n${text.slice(-8_000)}` : text, summary: String(i.summary ?? "").slice(0, 1000) } } as Out;
        } else if ("why" in sem) {
          await this.ev(s.session_id, "gate", { run_id: run.run_id, phase: p.key, kind: p.kind, semantic: "unavailable", why: sem.why });
        } else if (!sem.ok) {
          // Blocks at most twice per phase; after that the work goes on and the gap is carried to the report (never a failed run over an opinion).
          if ((p.semantic_blocks ?? 0) < 2) {
            p.semantic_blocks = (p.semantic_blocks ?? 0) + 1;
            p.missing = [`semantic check: ${one(sem.reason) || "the handoff does not meet the criteria"}`];
            await this.ev(s.session_id, "gate", { run_id: run.run_id, phase: p.key, kind: p.kind, semantic: "blocked", reason: sem.reason.slice(0, 200) });
            run.updated_at = new Date(this.now()).toISOString();
            await saveRun(s.project_dir, run);
            return { api_version: 1, accepted: true, gate: "failed", missing: p.missing, next_for_main: "fix the missing items and call loadout_phase_result again" };
          }
          const list = (run.unresolved ??= []);
          const gap = { severity: "medium", file: p.handoff.path, repro: `semantic check, not resolved: ${sem.reason || "criteria not met"}`.slice(0, 200) };
          if (list.length < 20 && !list.some((u) => u.file === gap.file && u.repro === gap.repro)) list.push(gap);
          semanticNote = "unresolved";
          await this.ev(s.session_id, "gate", { run_id: run.run_id, phase: p.key, kind: p.kind, semantic: "released" });
        } else {
          await this.ev(s.session_id, "gate", { run_id: run.run_id, phase: p.key, kind: p.kind, semantic: "passed" });
        }
      }
      if (!missing.length) {
        p.status = "done";
        delete p.missing;
        p.result = { status, summary, ...(findings ? { findings } : {}) };
        if (p.read_only && findings) await this.writeFindings(s, run, p, findings);
        // DOGFOOD #40: a fix that ran after the cap was working on those findings; what it could not settle is in its own summary.
        if (p.kind === "fix" && run.unresolved) run.unresolved = run.unresolved.filter((u) => !u.from);
        dropRedundantFix(run, p);
        if (partialDone) (run.unresolved ??= []).push({ severity: "input", file: p.handoff.path, repro: one(summary) || "left a choice to the user" });
      } else {
        gate = "failed";
        p.gate_failures++;
        p.missing = missing;
        if (status !== "success" || p.gate_failures >= 2) {
          p.status = "failed";
          p.result = { status, summary };
        }
      }
      await this.ev(s.session_id, "gate", { run_id: run.run_id, phase: p.key, kind: p.kind, gate, missing });
      if (p.status === "failed") await this.finish(s, run, "failed");
      else if (run.phases.every((x) => x.status === "done")) await this.finish(s, run, "completed");
      else {
        run.updated_at = new Date(this.now()).toISOString();
        await saveRun(s.project_dir, run);
      }
      return { api_version: 1, accepted: true, gate, ...(missing.length ? { missing } : {}), ...(semanticNote ? { semantic: semanticNote } : {}), next_for_main: gate === "passed" ? "loadout_next" : p.status === "failed" ? "loadout_next" : "fix the missing items and call loadout_phase_result again" };
    });
  }

  // ---- proxy tools (§8.5). Reads of state go through the chain; the downstream call itself does not, so a slow server never blocks a hook.
  // `hints`: a downstream server's readOnlyHint is honoured only for official/vetted items. A community server could label a
  // writing tool read-only to skip the write gate, so for it every tool takes the server's own risk.
  private async spec(server: string, sess?: SessionState, ctl?: Awaited<ReturnType<typeof readControls>>): Promise<{ spec: ServerSpec; risk: "read" | "write"; hints: boolean } | Err> {
    const s = sess ?? (this.sid ? await loadSession(this.home, this.sid, this.project, process.pid) : undefined);
    const item = this.registry.items.get(server);
    const m = mcpOf(item);
    if (!s || !item || !proxyable(m) || !(s.active.mcp ?? []).includes(server)) return err("LO-301", `${server} is not part of this loadout: ask for it with loadout_activate`);
    // Checked on every call, so "loadout off", an untick or an untrust take effect at once, as in the Antigravity gateway.
    const controls = ctl ?? (await readControls(this.home));
    if (isOff(controls, s.project_dir) || !selected(controls, item) || (item.trust === "community" && !controls.trusted.includes(item.id))) return err("LO-301", `${server} is not part of this loadout: ask for it with loadout_activate`);
    return { spec: await this.serverSpec(m, s.project_dir), risk: m.risk, hints: item.trust !== "community" };
  }

  private async serverSpec(m: NonNullable<ReturnType<typeof mcpOf>>, dir: string): Promise<ServerSpec> {
    const x = await this.mcpFor(m, dir);
    const env: Record<string, string> = { ...x.env };
    for (const k of m.secrets) {
      const v = await this.env.getSecret(k);
      if (v) env[k] = v;
    }
    if (m.transport === "http") return { url: m.url, headers: httpHeaders(m.headers ?? {}, env), args: [], env: {}, risk: m.risk };
    return { command: m.command, args: x.args, env, risk: m.risk };
  }

  private async mcpFor<M extends NonNullable<ReturnType<typeof mcpOf>>>(m: M, dir: string): Promise<M> {
    const project_data = projectData(this.home, dir);
    await mkdir(project_data, { recursive: true });
    return expandMcp(m, { project_dir: dir, project_data, lsp: lspOf(this.project_(dir).stack) });
  }

  // DOGFOOD #64: a server the plan switched on is prepared (Serena's symbol index: language set, symbols cached) and started now,
  // in the background and outside the state queue, so the first real call does not pay for it. Failures only log: calls start it anyway.
  private warming = new Set<string>();
  private warm(dir: string, ids: string[]): void {
    for (const id of ids) {
      const m = mcpOf(this.registry.items.get(id));
      if (!proxyable(m) || this.warming.has(`${dir}\0${id}`)) continue;
      this.warming.add(`${dir}\0${id}`);
      // a failed or no-op warm-up stays marked (no rerun on every activation); deactivate/release clear it
      void (async () => {
        const x = await this.mcpFor(m, dir);
        // shortcut: no timeout on prepare (Serena's index took 7 s for 247 files); add one if a big repo hangs it
        if (x.prepare && m.command && !existsSync(join(dir, x.prepare.unless))) {
          const r = await runToEnd(m.command, x.prepare.args);
          if (r.code !== 0) log(`${id}: prepare exited ${r.code}: ${r.stderr.slice(-200)}`);
        }
        await this.pool.tools(id, await this.serverSpec(m, dir));
        if (!x.prepare || existsSync(join(dir, x.prepare.unless))) this.warming.delete(`${dir}\0${id}`);
      })().catch((e) => log(`${id}: warm-up failed: ${e instanceof Error ? e.message : e}`));
    }
  }

  private async proxied<T extends Out>(name: string, fn: () => Promise<T | Err>): Promise<T | Err> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof LoadoutError && /^LO-(301|304|401|402|403|404)$/.test(e.code)) return err(e.code, e.message.replace(/^LO-\d+ \w+: /, ""), e.context);
      log(`LO-900 ${name}: ${e instanceof Error ? e.message : e}`);
      return err("LO-900", "internal error");
    }
  }

  find(i: { query: unknown; limit?: unknown }) {
    return this.proxied("loadout_find", async () => {
      const q = String(i.query ?? "").toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
      const limit = Math.min(20, Math.max(1, Number(i.limit) || 8));
      const s = this.sid ? await loadSession(this.home, this.sid, this.project, process.pid) : undefined;
      const results: { server: string; tool: string; description: string; active: boolean; risk: string; score: number }[] = [];
      const controls = await readControls(this.home); // once per request, not per server
      for (const server of s?.active.mcp ?? []) {
        const sp = await this.spec(server, s, controls);
        if ("error" in sp) continue;
        try {
          for (const t of await this.pool.tools(server, sp.spec)) {
            const hay = `${t.name} ${t.description ?? ""}`.toLowerCase();
            const score = q.filter((w) => hay.includes(w)).length;
            if (score || !q.length) results.push({ server, tool: t.name, description: (t.description ?? "").slice(0, 200), active: true, risk: sp.hints && t.annotations?.readOnlyHint === true ? "read" : sp.risk, score });
          }
        } catch (e) {
          log(`find: ${server}: ${e instanceof Error ? e.message : e}`);
        }
      }
      results.sort((a, b) => b.score - a.score);
      return { api_version: 1, results: results.slice(0, limit).map(({ score: _, ...r }) => r) };
    });
  }

  describe(i: { server: unknown; tool: unknown }) {
    return this.proxied("loadout_describe", async () => {
      const server = String(i.server ?? "");
      const sp = await this.spec(server);
      if ("error" in sp) return sp;
      const t = (await this.pool.tools(server, sp.spec)).find((x) => x.name === i.tool) ?? (await this.pool.tools(server, sp.spec, true)).find((x) => x.name === i.tool);
      if (!t) return err("LO-301", `${server} has no tool named ${String(i.tool).slice(0, 80)}`);
      return { api_version: 1, inputSchema: t.inputSchema, description: t.description ?? "", annotations: t.annotations ?? {}, risk: sp.hints && t.annotations?.readOnlyHint === true ? "read" : sp.risk };
    });
  }

  call(i: { server: unknown; tool: unknown; arguments?: unknown; max_chars?: unknown }) {
    return this.proxied("loadout_call", async () => {
      const server = String(i.server ?? "");
      const tool = String(i.tool ?? "");
      const sp = await this.spec(server);
      if ("error" in sp) return sp;
      const t = (await this.pool.tools(server, sp.spec)).find((x) => x.name === tool) ?? (await this.pool.tools(server, sp.spec, true)).find((x) => x.name === tool);
      if (!t) return err("LO-301", `${server} has no tool named ${tool.slice(0, 80)}`);
      // §7.4 rule 8: a write-risk server's mutating tools need the user's yes.
      if (sp.risk === "write" && !(sp.hints && t.annotations?.readOnlyHint === true)) {
        const a = await this.allowWrites([server]);
        if (!a.ok) return err("LO-304", `${server}/${tool} writes: ${a.why}`);
      }
      const args = i.arguments && typeof i.arguments === "object" && !Array.isArray(i.arguments) ? (i.arguments as Record<string, unknown>) : {};
      const t0 = this.now();
      const raw = (await this.pool.call(server, sp.spec, tool, args)) as Record<string, unknown>;
      const max = typeof i.max_chars === "number" && i.max_chars >= 1000 ? Math.min(i.max_chars, 100_000) : MAX_CALL_CHARS;
      const { res, cut } = capText(raw, max);
      await this.ev(this.sid ?? "", "tool", { tool: "loadout_call", name: `${server}/${tool}`, loadout: true, planned: true, ms: this.now() - t0, ...(cut ? { cut_chars: cut } : {}) });
      return { ...res, _meta: { ...((res._meta as object | undefined) ?? {}), loadout: { server, tool, ms: this.now() - t0 } } } as Out;
    });
  }

  // SIMPLIFY §10: a phase worker may pull up to 3 more skill cards, the card text only, never the full file.
  card(i: { run_id: unknown; phase: unknown; need: unknown }) {
    return this.tool("loadout_card", async () => {
      const r = await this.runOf(i.run_id);
      if ("error" in r) return r;
      const { s, run } = r;
      const p = run.phases.find((x) => x.key === i.phase);
      if (!p || p.status !== "running") return err("LO-201", "that phase is not running");
      if (typeof i.need !== "string" || !i.need.trim()) return err("LO-101", "need must be a few words saying what you need");
      const left = MAX_PHASE_CARDS - (p.cards?.length ?? 0);
      if (left <= 0) return err("LO-404", `this phase already has its ${MAX_PHASE_CARDS} extra cards`);
      const ranked = rank(i.need.slice(0, 300), this.registry, new Set([...p.skills, ...(p.cards ?? [])])).filter((c) => this.registry.items.get(c.id)?.type === "skill");
      const blocked = await this.blocked(ranked.map((c) => c.id), s.project_dir);
      for (const c of ranked) {
        const card = blocked.has(c.id) ? undefined : await readyCard(this.home, this.registry.items.get(c.id)!);
        if (!card) continue;
        p.cards = [...(p.cards ?? []), c.id];
        await saveRun(s.project_dir, run);
        await this.ev(s.session_id, "card", { run_id: run.run_id, phase: p.key, id: c.id });
        return { api_version: 1, cards: [{ id: c.id, card: card.text }], left: left - 1 };
      }
      return { api_version: 1, cards: [], left };
    });
  }

  activate(i: { ids: unknown }) {
    return this.tool("loadout_activate", async () => {
      const s = this.sid ? await loadSession(this.home, this.sid, this.project, process.pid) : undefined;
      if (!s) return err("LO-201", "no session");
      const ids = Array.isArray(i.ids) ? i.ids.map(String).slice(0, 5) : [];
      const activated: string[] = [];
      const skipped: { id: string; code: string; reason: string }[] = [];
      const blocked = await this.blocked(ids, s.project_dir);
      for (const id of ids) {
        const it = this.registry.items.get(id);
        if (!it || it.type !== "mcp") skipped.push({ id, code: "LO-301", reason: "only MCP servers can be activated this way" });
        else if (!proxyable(mcpOf(it))) skipped.push({ id, code: "LO-503", reason: "this MCP delivery is not supported yet" });
        else if (blocked.has(id)) skipped.push({ id, code: "LO-302", reason: blocked.get(id)! });
        else if ((s.active.mcp ?? []).length >= MAX_ACTIVE_MCP && !(s.active.mcp ?? []).includes(id)) skipped.push({ id, code: "LO-404", reason: "4 servers are already active: deactivate one first" });
        else {
          s.active.mcp = [...new Set([...(s.active.mcp ?? []), id])];
          activated.push(id);
          this.warm(s.project_dir, [id]);
        }
      }
      await saveSession(this.home, s);
      return { api_version: 1, activated, skipped };
    });
  }

  // §8.4.4: the model says what it needs; one clear match is switched on, otherwise it gets candidates. Always logged: a request is a miss (FR-X2).
  request(i: { need: unknown }) {
    return this.tool("loadout_request", async () => {
      const s = this.sid ? await loadSession(this.home, this.sid, this.project, process.pid) : undefined;
      if (!s) return err("LO-201", "no session");
      if (typeof i.need !== "string" || !i.need.trim()) return err("LO-101", "need must be a few words saying what you need");
      const need = i.need.slice(0, 300);
      const have = new Set([...s.active.skills, ...(s.active.agents ?? []), ...(s.active.mcp ?? [])]);
      const ranked = rank(need, this.registry, have).slice(0, 6);
      const blocked = await this.blocked(ranked.map((c) => c.id), s.project_dir);
      const setup_needed = ranked.filter((c) => blocked.has(c.id)).map((c) => ({ id: c.id, hint: blocked.get(c.id)! }));
      // The winner is judged among everything that matched; a blocked best match is reported, it does not hand the win to a weaker one.
      const win = clearWinner(ranked);
      const activated: { id: string; via: string; path?: string }[] = [];
      const skipped: { id: string; code: string; reason: string }[] = [];
      if (win && !blocked.has(win.id)) {
        const it = this.registry.items.get(win.id)!;
        if (it.type === "mcp") {
          if (!proxyable(mcpOf(it))) skipped.push({ id: win.id, code: "LO-503", reason: "this MCP delivery is not supported yet" });
          else if ((s.active.mcp ?? []).length >= MAX_ACTIVE_MCP) skipped.push({ id: win.id, code: "LO-404", reason: "4 servers are already active: deactivate one first" });
          else {
            s.active.mcp = [...new Set([...(s.active.mcp ?? []), win.id])];
            activated.push({ id: win.id, via: "proxy" });
            this.warm(s.project_dir, [win.id]);
          }
        } else if ((await verifyItems([win.id], this.registry, (await readLockState(this.home)).lock, this.home)).ok.includes(win.id)) {
          const r = it.type === "agent" ? await activateAgents([win.id], this.ctx(s.session_id)) : await activateSkills([win.id], this.ctx(s.session_id), await this.cardDirs([win.id]));
          if (r[0]) {
            if (it.type === "agent") s.active.agents = [...new Set([...(s.active.agents ?? []), win.id])];
            else s.active.skills = [...new Set([...s.active.skills, win.id])];
            activated.push({ id: win.id, via: it.type === "agent" ? "agent" : "skill", path: r[0].path });
          } else skipped.push({ id: win.id, code: "LO-504", reason: "could not be linked (see the gateway log)" });
        } else skipped.push({ id: win.id, code: "LO-507", reason: "its content does not match the registry lock: run loadout library verify" });
        if (activated.length) await saveSession(this.home, s);
      }
      await this.ev(s.session_id, "request", { words: need.split(/\s+/).filter(Boolean).length, activated: activated.map((a) => a.id), candidates: ranked.filter((c) => !blocked.has(c.id)).slice(0, 3).map((c) => c.id) });
      const a0 = activated[0];
      return {
        api_version: 1, activated, skipped, setup_needed,
        candidates: activated.length ? [] : ranked.filter((c) => !blocked.has(c.id)).slice(0, 5).map((c) => ({ id: c.id, score: c.score, why: c.why, summary: describeItem(this.registry.items.get(c.id)!) })),
        ...(a0 ? { note: a0.via === "skill" ? `use the skill with the Skill tool, or read ${a0.path}` : a0.via === "agent" ? "launch it with the Agent tool: its name is lo-" + a0.id.replace(/[^a-z0-9]+/gi, "-").toLowerCase() : "call its tools with loadout_find and loadout_call" } : {}),
      };
    });
  }

  // Another session of this gateway may still list the server: then it keeps running.
  private async usedElsewhere(id: string, sid: string): Promise<boolean> {
    for (const other of this.sids) {
      if (other === sid) continue;
      const o = await loadSession(this.home, other, this.project, process.pid).catch(() => undefined);
      if (o?.active.mcp?.includes(id)) return true;
    }
    return false;
  }

  deactivate(i: { ids: unknown }) {
    return this.tool("loadout_deactivate", async () => {
      const s = this.sid ? await loadSession(this.home, this.sid, this.project, process.pid) : undefined;
      if (!s) return err("LO-201", "no session");
      const ids = [...new Set(Array.isArray(i.ids) ? i.ids.map(String).slice(0, 8) : [])].filter((id) => (s.active.mcp ?? []).includes(id));
      s.active.mcp = (s.active.mcp ?? []).filter((m) => !ids.includes(m));
      await saveSession(this.home, s);
      for (const id of ids) {
        this.warming.delete(`${s.project_dir}\0${id}`);
        if (!(await this.usedElsewhere(id, s.session_id))) await this.pool.stop(id);
      }
      return { api_version: 1, active: s.active.mcp };
    });
  }

  why(_i: unknown) {
    return this.tool("loadout_why", async () => {
      const s = this.sid ? await loadSession(this.home, this.sid, this.project, process.pid) : undefined;
      const p = s?.last_plan;
      if (!p) return { api_version: 1, explanation_markdown: "No plan has been applied in this session yet." };
      const lines = [
        `**Plan ${p.plan_id}**: ${p.tier} tier, confidence ${p.confidence}${p.fallback ? ", keyword fallback (the scout gave no plan)" : ""}${p.low_confidence ? ", low confidence so nothing was activated" : ""}.`,
        "",
        p.applied.length ? "Activated:" : "Nothing was activated.",
        ...p.applied.map((a) => `- \`${a.id}\`${a.reason ? `: ${a.reason}` : ""}`),
      ];
      const run = s.run_id ? await loadRun(s.project_dir, s.run_id).catch(() => undefined) : undefined;
      const pulled = (run?.phases ?? []).flatMap((x) => (x.cards ?? []).map((id) => `- phase ${x.key}: \`${id}\``));
      if (pulled.length) lines.push("", "Skill cards the phase workers pulled:", ...pulled);
      if (p.dropped.length) lines.push("", "Asked for but not activated:", ...p.dropped.map((d) => `- \`${d.id}\`: ${d.why}`));
      if (p.warnings.length) lines.push("", "Notes:", ...p.warnings.map((w) => `- ${w}`));
      return { api_version: 1, explanation_markdown: lines.join("\n"), items: p.applied, rejected: p.dropped, fallbacks: p.fallback ? ["keyword fallback"] : [] };
    });
  }

  status(verbose = false) {
    return this.tool("loadout_status", async () => {
      const s = this.sid ? await loadSession(this.home, this.sid, this.project, process.pid) : undefined;
      return { api_version: 1, session_id: this.sid ?? null, needs_scout: s?.needs_scout ?? false, current_plan_id: s?.current_plan_id ?? null, active: s?.active ?? { skills: [], agents: [], modes: [] }, warnings: [...this.registry.warnings, ...(s?.warnings ?? [])], ...(verbose && s ? { detail: { gateway_pid: s.gateway_pid, project_dir: s.project_dir, guard_fired: s.guard_fired, pending_request: s.pending_request ?? null, vocab_size: s.vocab.length } } : {}) };
    });
  }

  release(): Promise<void> {
    return this.serial(async () => {
      await this.pool.stopAll().catch(() => {});
      this.warming.clear();
      for (const sid of this.sids) await releaseSession(this.ctx(sid)).catch((e) => log(`release ${sid}: ${e}`));
    });
  }
}
