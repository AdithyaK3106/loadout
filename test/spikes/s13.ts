import { randomBytes } from "node:crypto";
import { chmod, readFile, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { installShim, isPrivateKeyring } from "../integration/fixtures/secret-tool-shim";
import { writeFileAtomic } from "../../src/platform/fsx";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { fileBackend } from "../../src/platform/secrets/file";
import { keychainBackend } from "../../src/platform/secrets/keychain";
import { dpapiBackend, PROTECT_PS, UNPROTECT_PS } from "../../src/platform/secrets/dpapi";
import { backendInfo, DPAPI_TIMEOUT_MS, pickBackend, runTool, SECRETS_TIMEOUT_MS, selectBackend, type Backend, type SecretsDeps, secretsDeps } from "../../src/platform/secrets";
import type { RunOutcome, Spike } from "./harness/spike";

type Steps = Record<string, boolean>;
export interface FileEvidence { steps: Steps; leakInErrors: boolean; fileMode: number; homeMode: number; tightened: boolean; warn: boolean }
const NA = { status: "n/a (platform)" } as const;
type Na = typeof NA;
export type KeychainEvidence = Na | { status: "ran"; steps: Steps; cleanedUp: boolean; maxMs: number; failedAddExit: number | null; failedAddSecurityLine: boolean; findNotFoundExit: number | null; deleteNotFoundExit: number | null };
export type DpapiEvidence = Na | { status: "ran"; steps: Steps; cleanedUp: boolean; maxMs: number; errors?: string[]; rawProbe?: string; bisect?: Record<string, string> };
export type IcaclsEvidence = Na | { status: "ran"; listing: string };
export type ClmEvidence = Na | { languageMode: string; ok: boolean; err?: string };
export type LibsecretEvidence =
  | Na
  | { status: "pending CI"; reason: string }
  | { status: "ran"; steps: Steps; calls: number; valueInArgv: number; valueInEnv: number; valueInCmdline: number; cmdlineChecked: number; cleanedUp: boolean; maxMs: number };

export const parseStock = {
  dpkg: (code: number | null, out: string) => (code === null ? "unknown" : code !== 0 || out.startsWith("un") || !out.startsWith("ii") ? "not-installed" : "installed"),
  candidate: (out: string) => /Candidate:\s*(\S+)/.exec(out)?.[1]?.replace(/^\(none\)$/, "none") ?? "unknown",
};

const NEED = ["missingIsUndefined", "roundTrip", "overwrite", "empty", "deleteThenUndefined", "deleteIdempotent"];
// Every expected step must be present and true: an empty `steps` is missing evidence, not a pass.
const stepNotes = (who: string, steps: Steps) => NEED.filter((k) => steps[k] !== true).map((k) => `${who}: step ${k} ${k in steps ? "failed" : "missing"}`);

// Principals that make a secrets file readable by more than its owner.
const BROAD = /Everyone|BUILTIN\\Users|Authenticated Users/i;

// Judge sees only booleans, counts, modes and ms (T-06-33); direct evidence only (CR-01).
// Findings (blocked keychain prompt, CLM) are notes that do not fail the verdict while the file fallback is proven (D-11).
export function judge(i: { file: FileEvidence; libsecret: LibsecretEvidence; platform?: NodeJS.Platform; keychain?: KeychainEvidence; dpapi?: DpapiEvidence; icacls?: IcaclsEvidence; clm?: ClmEvidence; phase7?: Record<string, unknown> }): RunOutcome {
  const platform = i.platform ?? "linux";
  const fails: string[] = [];
  const findings: string[] = [];
  const f = i.file;
  fails.push(...stepNotes("file", f.steps));
  if (f.leakInErrors) fails.push("file: value found in an error message");
  if (platform !== "win32") {
    if (f.fileMode !== 0o600) fails.push(`file: secrets.env mode ${f.fileMode.toString(8)}, want 600`);
    if (f.homeMode !== 0o700) fails.push(`file: home mode ${f.homeMode.toString(8)}, want 700`);
    if (!f.tightened) fails.push("file: loose mode not tightened");
  }
  if (!f.warn) fails.push("file: backendInfo.warn not true");
  const fileOk = fails.length === 0;
  const numbers: Record<string, unknown> = { file: f, phase7Checks: i.phase7 ?? NA.status };
  let pending: string | undefined;

  const ic = i.icacls ?? NA;
  numbers.icacls = ic;
  if (ic.status === "ran") {
    const hit = BROAD.exec(ic.listing)?.[0];
    if (hit) fails.push(`file: icacls lists ${hit} (not owner-only)`);
    if (ic.listing.trim() === "") fails.push("file: no icacls evidence");
  }

  const l = i.libsecret;
  if (l.status === "pending CI") (numbers.libsecret = { ...l }), (pending = `libsecret live run pending CI (${l.reason})`);
  else if (l.status === "n/a (platform)") numbers.libsecret = { ...l };
  else {
    const n: string[] = stepNotes("libsecret", l.steps);
    if (l.maxMs >= SECRETS_TIMEOUT_MS) n.push(`libsecret: a call took ${l.maxMs} ms, the timeout is ${SECRETS_TIMEOUT_MS}`);
    if (l.valueInArgv) n.push("libsecret: value found in argv");
    if (l.valueInEnv) n.push("libsecret: value found in env");
    if (l.valueInCmdline) n.push("libsecret: value found in /proc cmdline");
    if (l.calls < 3) n.push(`libsecret: only ${l.calls} shim calls, want >= 3`);
    if (l.cmdlineChecked < 1) n.push("libsecret: no /proc cmdline evidence");
    if (!l.cleanedUp) n.push("libsecret: item not cleaned up");
    fails.push(...n);
    numbers.libsecret = { ...l, status: n.length ? "no-go" : "go" };
  }

  const k = i.keychain ?? NA;
  if (k.status === "ran") {
    const blocked = k.maxMs >= SECRETS_TIMEOUT_MS;
    const n: string[] = [];
    if (blocked) findings.push(`keychain: keychain blocked (finding): a call took ${k.maxMs} ms, the timeout is ${SECRETS_TIMEOUT_MS}`);
    else n.push(...stepNotes("keychain", k.steps));
    if (!k.cleanedUp) n.push("keychain: item not cleaned up");
    fails.push(...n);
    numbers.keychain = { ...k, status: blocked ? "blocked" : n.length ? "no-go" : "go" };
  } else numbers.keychain = k;

  const d = i.dpapi ?? NA;
  if (d.status === "ran") {
    const n = stepNotes("dpapi", d.steps);
    if (d.maxMs >= DPAPI_TIMEOUT_MS) n.push(`dpapi: a call took ${d.maxMs} ms, the timeout is ${DPAPI_TIMEOUT_MS}`);
    if (d.errors?.length) n.push(...d.errors.map((e) => `dpapi error: ${e}`));
    if (!d.cleanedUp) n.push("dpapi: item not cleaned up");
    fails.push(...n);
    numbers.dpapi = { ...d, status: n.length ? "no-go" : "go" };
  } else numbers.dpapi = d;

  const c = i.clm ?? NA;
  numbers.clm = c;
  if ("ok" in c && !c.ok) findings.push(`dpapi: blocked under ${c.languageMode} (finding)`);

  if (findings.length) numbers.fallback = fileOk ? "file backend proven in this run (file arm go)" : "file backend NOT proven (file arm failed)";
  const notes = [...fails, ...findings];
  if (pending) notes.push(pending);
  // Pending is not a failure (D-08) but must show up in the ledger notes, not only in numbers.
  return { verdict: fails.length ? "no-go" : "go", notes, numbers };
}

const KEY = "S13_KEY";
// Probe for a ProtectedData-based DPAPI script (07-07): Protect then Unprotect the stdin bytes, print the round-tripped base64.
export const PD_PROBE_PS = `$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$c = [System.Security.Cryptography.ProtectedData]::Protect($in, $null, 'CurrentUser')
[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect($c, $null, 'CurrentUser'))`;
const lines = (v: string) => [v, ...v.split("\n")];

// Error text is evidence; the backend never puts values in it, and any value line is redacted anyway.
export const scrubErr = (m: string, value: string): string => lines(value).reduce((t, n) => (n ? t.replaceAll(n, "<VALUE>") : t), m).replace(/\s+/g, " ").slice(0, 200);

async function suite(b: Backend, value: string): Promise<{ steps: Steps; leak: boolean; maxMs: number; errors: string[] }> {
  const steps: Steps = {};
  const errors: string[] = [];
  let leak = false;
  let maxMs = 0;
  const step = async (name: string, f: () => Promise<boolean>) => {
    const t = Date.now();
    try {
      steps[name] = await f();
    } catch (e) {
      steps[name] = false;
      errors.push(`${name}: ${scrubErr(String((e as Error).message), value)}`);
      if (lines(value).some((n) => String((e as Error).message).includes(n))) leak = true;
    }
    maxMs = Math.max(maxMs, Date.now() - t);
  };
  await step("missingIsUndefined", async () => (await b.get(KEY)) === undefined);
  await step("roundTrip", async () => (await b.set(KEY, value), (await b.get(KEY)) === value));
  await step("overwrite", async () => (await b.set(KEY, "second"), (await b.get(KEY)) === "second"));
  await step("empty", async () => (await b.set(KEY, ""), (await b.get(KEY)) === ""));
  await step("deleteThenUndefined", async () => (await b.delete(KEY), (await b.get(KEY)) === undefined));
  await step("deleteIdempotent", async () => (await b.delete(KEY), true));
  return { steps, leak, maxMs, errors };
}

const hex = (n: number) => randomBytes(n).toString("hex");

export const s13: Spike = {
  id: "S13",
  noClaude: true,
  fallback: "0600 file with a warning",
  async prepare() {
    // D-07: never contacts the user's secrets service; the stock bus address is only checked for being non-empty.
    const stockEnv = { ...process.env, PATH: process.env.LOADOUT_STOCK_PATH ?? process.env.PATH, DBUS_SESSION_BUS_ADDRESS: process.env.LOADOUT_STOCK_DBUS ?? process.env.DBUS_SESSION_BUS_ADDRESS };
    const stockDeps: SecretsDeps = { ...secretsDeps, platform: process.platform, os: { ...realOs(), env: stockEnv } };
    const probe = async (cmd: string, args: string[]) => runToEnd(cmd, args, { os: stockDeps.os }).catch(() => undefined);
    const dp = await probe("dpkg-query", ["-W", "-f=${db:Status-Abbrev}", "libsecret-tools"]);
    const apt = await probe("apt-cache", ["policy", "libsecret-tools"]);
    const stock = {
      secretToolOnPath: stockDeps.hasTool("secret-tool", stockDeps.os),
      dbusSession: (stockEnv.DBUS_SESSION_BUS_ADDRESS ?? "") !== "",
      libsecretTools: dp ? parseStock.dpkg(dp.code, dp.stdout) : "unknown",
      candidate: apt ? parseStock.candidate(apt.stdout) : "unknown",
      selection: pickBackend(stockDeps),
      keyringNote: "login keyring locked on this machine (observed during research, 06-RESEARCH.md)",
    };
    return {
      probe: "n/a",
      numbers: {
        stock,
        timeoutMs: SECRETS_TIMEOUT_MS,
      },
    };
  },
  async runOnce({ sb }) {
    const value = `lo-test-secret-${hex(6)}\nl2="q"=x ü`;
    const plat = process.platform;
    const mk = (env: Record<string, string | undefined>, service = "loadout"): SecretsDeps => ({ ...secretsDeps, platform: plat, os: { ...realOs(), env }, service });

    // File suite, always.
    const home = join(sb.root, "loadout-home");
    const fdeps = mk({ ...process.env, LOADOUT_HOME: home });
    const fb = fileBackend(fdeps);
    const fs = await suite(fb, value);
    await fb.set(KEY, "x");
    const win = plat === "win32";
    const secretsFile = join(home, "secrets.env");
    // POSIX modes mean nothing on win32; the judge checks the icacls end state instead (D-11).
    const fileMode = win ? 0o600 : (await stat(secretsFile)).mode & 0o777;
    const homeMode = win ? 0o700 : (await stat(home)).mode & 0o777;
    let tightened = true;
    if (!win) {
      await chmod(secretsFile, 0o644);
      await fb.get(KEY);
      tightened = ((await stat(secretsFile)).mode & 0o777) === 0o600;
    }
    let icacls: IcaclsEvidence = NA;
    if (win) {
      const r = await runTool("icacls", [secretsFile], { input: "", os: realOs(), timeoutMs: SECRETS_TIMEOUT_MS });
      icacls = { status: "ran", listing: r.stdout.replaceAll(secretsFile, "<FILE>").replaceAll(process.env.COMPUTERNAME || "<none>", "<HOST>").trim() };
    }
    await fb.delete(KEY);
    const file: FileEvidence = { steps: fs.steps, leakInErrors: fs.leak, fileMode, homeMode, tightened, warn: backendInfo({ ...fdeps, platform: "linux", hasTool: () => false }).warn };

    // Libsecret suite, private keyring only (D-08, D-09).
    let libsecret: LibsecretEvidence;
    let shimEvidence: unknown[] = [];
    const live = mk(process.env);
    if (plat !== "linux") libsecret = NA;
    else if (!isPrivateKeyring()) libsecret = { status: "pending CI", reason: "not in a private keyring session" };
    else if (pickBackend(live) !== "libsecret") libsecret = { status: "pending CI", reason: "secret-tool not on PATH" };
    else {
      const { binDir, log } = await installShim(join(sb.root, "shim"));
      const deps = mk({ ...process.env, PATH: binDir + delimiter + (process.env.PATH ?? "") }, `loadout-spike-${hex(4)}`);
      const b = selectBackend(deps);
      let r: Awaited<ReturnType<typeof suite>>;
      let cleanedUp = false;
      try {
        r = await suite(b, value);
      } finally {
        // delete must succeed (a locked keyring throws), then the item must be gone
        cleanedUp = await b.delete(KEY).then(() => b.get(KEY)).then((v) => v === undefined, () => false);
      }
      type L = { argv: string[]; env: Record<string, string>; procCmdline: string | null };
      const text = await readFile(log, "utf8").catch(() => "");
      const ls = text.trim() === "" ? [] : text.trim().split("\n").map((x) => JSON.parse(x) as L);
      const has = (h: string) => lines(value).some((n) => h.includes(n));
      shimEvidence = ls.map((l) => ({
        argv: l.argv.some(has) ? "<REDACTED>" : l.argv,
        envKeys: Object.keys(l.env).sort(),
        procCmdlineRead: l.procCmdline !== null,
      }));
      libsecret = {
        status: "ran",
        steps: r.steps,
        calls: ls.length,
        valueInArgv: ls.filter((l) => has(l.argv.join("\0"))).length,
        valueInEnv: ls.filter((l) => has(Object.values(l.env).join("\0"))).length,
        valueInCmdline: ls.filter((l) => has(l.procCmdline ?? "")).length,
        cmdlineChecked: ls.filter((l) => l.procCmdline !== null).length,
        cleanedUp,
        maxMs: r.maxMs,
      };
    }
    // Per-OS arms (D-11): service names carry a nonce, items are deleted in finally and asserted absent (T-07-18).
    const cleanup = (b: Backend) => b.delete(KEY).then(() => b.get(KEY)).then((v) => v === undefined, () => false);
    let keychain: KeychainEvidence = NA;
    let dpapi: DpapiEvidence = NA;
    let clm: ClmEvidence = NA;
    let phase7: Record<string, unknown> | undefined;
    if (plat === "darwin") {
      const deps = mk(process.env, `loadout-spike-${hex(4)}`);
      const b = keychainBackend(deps);
      let r: Awaited<ReturnType<typeof suite>> | undefined;
      let cleanedUp = false;
      try {
        r = await suite(b, value);
      } finally {
        cleanedUp = await cleanup(b);
      }
      const sec = (args: string[], input = "") => runTool("/usr/bin/security", args, { input, os: deps.os, timeoutMs: SECRETS_TIMEOUT_MS }).catch((e) => ({ code: null as number | null, stdout: "", stderr: String((e as Error).message) }));
      const bad = await sec(["-i"], "no-such-command\n");
      const nf = await sec(["find-generic-password", "-s", deps.service, "-a", "NOPE", "-w"]);
      const dn = await sec(["delete-generic-password", "-s", deps.service, "-a", "NOPE"]);
      const hasLine = (t: string) => t.split("\n").some((x) => x.startsWith("security:"));
      keychain = { status: "ran", steps: r?.steps ?? {}, cleanedUp, maxMs: r?.maxMs ?? 0, failedAddExit: bad.code, failedAddSecurityLine: hasLine(bad.stdout) || hasLine(bad.stderr), findNotFoundExit: nf.code, deleteNotFoundExit: dn.code };
      phase7 = {
        "security -i exit status on a failed add (A3)": { exit: bad.code, securityLine: keychain.failedAddSecurityLine },
        "find/delete not-found exit 44 (A2)": { find: nf.code, delete: dn.code },
        "no GUI prompt for items made by /usr/bin/security (A6)": { maxMs: keychain.maxMs, timedOut: keychain.maxMs >= SECRETS_TIMEOUT_MS },
      };
    } else if (plat === "win32") {
      const deps = mk({ ...process.env, LOADOUT_HOME: join(sb.root, "dpapi-home") }, `loadout-spike-${hex(4)}`); // cipher files stay in the sandbox
      const b = dpapiBackend(deps);
      let r: Awaited<ReturnType<typeof suite>> | undefined;
      let cleanedUp = false;
      try {
        r = await suite(b, value);
      } finally {
        cleanedUp = await cleanup(b);
      }
      dpapi = { status: "ran", steps: r?.steps ?? {}, cleanedUp, maxMs: r?.maxMs ?? 0, errors: r?.errors ?? [] };
      // CLM arm: run the Protect/Unprotect scripts with a lockdown policy and record the language mode (A4).
      const ps = (script: string, input: string) =>
        runTool("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { input, os: deps.os, env: { __PSLockdownPolicy: "4" }, timeoutMs: SECRETS_TIMEOUT_MS }).catch((e) => ({ code: null as number | null, stdout: "", stderr: String((e as Error).message) }));
      // Direct probe without lockdown and with the full DPAPI timeout: exit code and scrubbed stderr show timeout vs real error.
      const raw = await runTool("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(PROTECT_PS, "utf16le").toString("base64")], { input: Buffer.from("v1:x", "utf8").toString("base64"), os: deps.os, timeoutMs: DPAPI_TIMEOUT_MS }).catch((e) => ({ code: null as number | null, stdout: "", stderr: String((e as Error).message) }));
      // Bisect where PowerShell hangs: stdin read only, a bare statement, SecureString convert with no stdin, then the full protect script.
      const bisect: Record<string, string> = {};
      for (const [k, script, input] of [["stdinRead", "[Console]::In.ReadToEnd().Length", "abc"], ["noStdin", "'ok'", ""], ["protectedData", PD_PROBE_PS, Buffer.from("v1:x", "utf8").toString("base64")], ["secureString", "ConvertTo-SecureString -String 'x' -AsPlainText -Force | ConvertFrom-SecureString | Measure-Object -Character | ForEach-Object { $_.Characters }", ""]] as const) {
        const t0 = Date.now();
        const x = await runTool("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { input, os: deps.os, timeoutMs: 15000 }).catch((e) => ({ code: null as number | null, stdout: "", stderr: String((e as Error).message) }));
        bisect[k] = `exit ${x.code}, ${Date.now() - t0} ms, stdout ${scrubErr(x.stdout, "")}, stderr ${scrubErr(x.stderr, "")}`;
      }
      dpapi = { ...dpapi, rawProbe: `exit ${raw.code}, stdout ${raw.stdout.trim().length} chars, stderr: ${scrubErr(raw.stderr, "")}`, bisect } as DpapiEvidence;
      const mode = await ps("$ExecutionContext.SessionState.LanguageMode", "");
      const enc = await ps(PROTECT_PS, Buffer.from("v1:x", "utf8").toString("base64"));
      const dec = enc.code === 0 && enc.stdout.trim() ? await ps(UNPROTECT_PS, enc.stdout.trim()) : enc;
      clm = { languageMode: mode.stdout.trim() || "unknown", ok: dec.code === 0 && Buffer.from(dec.stdout.trim(), "base64").toString("utf8") === "v1:x", err: dec.code === 0 ? undefined : scrubErr(dec.stderr, "") };
      phase7 = { "DPAPI under Constrained Language Mode (A4)": clm, "icacls owner-only end state": { listing: icacls.status === "ran" ? icacls.listing : "n/a" } };
    }
    await writeFileAtomic(join(sb.fixtures, "s13.json"), JSON.stringify({ file, libsecret, keychain, dpapi, icacls, clm, shim: shimEvidence }, null, 2));
    return judge({ file, libsecret, platform: plat, keychain, dpapi, icacls, clm, phase7 });
  },
};
