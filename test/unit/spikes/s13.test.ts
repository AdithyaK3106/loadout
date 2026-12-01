import { describe, expect, test } from "bun:test";
import { isPrivateKeyring } from "../../integration/fixtures/secret-tool-shim";
import { type DpapiEvidence, type FileEvidence, judge, type KeychainEvidence, type LibsecretEvidence, parseStock, scrubErr } from "../../spikes/s13";

const steps = { missingIsUndefined: true, roundTrip: true, overwrite: true, empty: true, deleteThenUndefined: true, deleteIdempotent: true };
const file = (o: Partial<FileEvidence> = {}): FileEvidence => ({ steps: { ...steps }, leakInErrors: false, fileMode: 0o600, homeMode: 0o700, tightened: true, warn: true, ...o });
const ran = (o: Record<string, unknown> = {}): LibsecretEvidence =>
  ({ status: "ran", steps: { ...steps }, calls: 3, valueInArgv: 0, valueInEnv: 0, valueInCmdline: 0, cmdlineChecked: 3, cleanedUp: true, maxMs: 50, ...o }) as LibsecretEvidence;
const pending: LibsecretEvidence = { status: "pending CI", reason: "not in a private keyring session" };

describe("s13 judge", () => {
  test("file ok, libsecret pending: go", () => {
    const o = judge({ file: file(), libsecret: pending });
    expect(o.verdict).toBe("go");
    expect(o.numbers.libsecret).toMatchObject({ status: "pending CI" });
    expect(o.notes.join()).toContain("pending CI"); // visible in the ledger notes (WR-08)
  });
  test("empty or incomplete steps are no-go, not go (WR-08)", () => {
    for (const bad of [{}, (({ empty: _, ...rest }) => rest)(steps)]) {
      const f = judge({ file: file({ steps: bad as Record<string, boolean> }), libsecret: pending });
      expect(f.verdict).toBe("no-go");
      expect(f.notes.join()).toContain("missing");
      const l = judge({ file: file(), libsecret: ran({ steps: bad }) });
      expect(l.verdict).toBe("no-go");
      expect(l.numbers.libsecret).toMatchObject({ status: "no-go" });
    }
  });
  test("a call at the timeout is no-go (WR-08)", () => {
    expect(judge({ file: file(), libsecret: ran({ maxMs: 5000 }) }).verdict).toBe("no-go");
  });
  test("both suites ok: go", () => {
    const o = judge({ file: file(), libsecret: ran() });
    expect(o.verdict).toBe("go");
    expect(o.numbers.libsecret).toMatchObject({ status: "go", calls: 3 });
  });
  test("bad file modes", () => {
    const o = judge({ file: file({ fileMode: 0o644, homeMode: 0o755, tightened: false, warn: false }), libsecret: pending });
    expect(o.verdict).toBe("no-go");
    expect(o.notes.filter((n) => n.startsWith("file:")).length).toBe(4);
  });
  test("failed step", () => {
    const o = judge({ file: file({ steps: { ...steps, roundTrip: false } }), libsecret: pending });
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("roundTrip");
  });
  test("error leak", () => {
    expect(judge({ file: file({ leakInErrors: true }), libsecret: pending }).verdict).toBe("no-go");
  });
  test.each([["valueInArgv", "argv"], ["valueInEnv", "env"], ["valueInCmdline", "cmdline"]])("%s", (k, word) => {
    const o = judge({ file: file(), libsecret: ran({ [k]: 1 }) });
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain(word);
  });
  test("not cleaned up", () => {
    expect(judge({ file: file(), libsecret: ran({ cleanedUp: false }) }).verdict).toBe("no-go");
  });
  test("no cmdline evidence or too few calls: no-go", () => {
    expect(judge({ file: file(), libsecret: ran({ cmdlineChecked: 0 }) }).verdict).toBe("no-go");
    expect(judge({ file: file(), libsecret: ran({ calls: 1 }) }).verdict).toBe("no-go");
  });
  test("libsecret step failure", () => {
    const o = judge({ file: file(), libsecret: ran({ steps: { ...steps, empty: false } }) });
    expect(o.verdict).toBe("no-go");
    expect(o.numbers.libsecret).toMatchObject({ status: "no-go" });
  });
});

describe("per-OS arms (D-11)", () => {
  const na = { status: "n/a (platform)" } as const;
  const kc = (o: Record<string, unknown> = {}) => ({ status: "ran", steps: { ...steps }, cleanedUp: true, maxMs: 50, failedAddExit: 1, failedAddSecurityLine: true, findNotFoundExit: 44, deleteNotFoundExit: 44, ...o }) as KeychainEvidence;
  const dp = (o: Record<string, unknown> = {}) => ({ status: "ran", steps: { ...steps }, cleanedUp: true, maxMs: 900, ...o }) as DpapiEvidence;
  const mac = (k: KeychainEvidence, f = file()) => judge({ file: f, libsecret: na, platform: "darwin", keychain: k, dpapi: na });
  const win = (o: Record<string, unknown> = {}) =>
    judge({ file: file({ fileMode: 0, homeMode: 0, tightened: false }), libsecret: na, platform: "win32", keychain: na, dpapi: dp(), icacls: { status: "ran", listing: "<FILE> HOST\\u:(F)" }, clm: { languageMode: "FullLanguage", ok: true }, ...o });

  test("darwin keychain go; other arms n/a, not pending", () => {
    const o = mac(kc());
    expect(o.verdict).toBe("go");
    expect(o.numbers.keychain).toMatchObject({ status: "go" });
    expect(o.numbers.libsecret).toEqual(na);
    expect(o.numbers.dpapi).toEqual(na);
    expect(o.notes.join()).not.toContain("pending");
  });
  test("darwin blocked prompt is a finding; go while file arm go", () => {
    const o = mac(kc({ maxMs: 5000, steps: {} }));
    expect(o.notes.join()).toContain("keychain blocked (finding)");
    expect(o.verdict).toBe("go");
    expect(String(o.numbers.fallback)).toContain("proven");
    const bad = mac(kc({ maxMs: 5000, steps: {} }), file({ steps: { ...steps, roundTrip: false } }));
    expect(bad.verdict).toBe("no-go");
    expect(String(bad.numbers.fallback)).toContain("NOT proven");
  });
  test("win32 dpapi + owner-only icacls: go, modes skipped", () => {
    const o = win();
    expect(o.verdict).toBe("go");
    expect(o.numbers.dpapi).toMatchObject({ status: "go" });
  });
  test("win32 empty-value step missing is no-go", () => {
    expect(win({ dpapi: dp({ steps: { ...steps, empty: false } }) }).verdict).toBe("no-go");
  });
  test.each(["Everyone:(R)", "BUILTIN\\Users:(RX)", "NT AUTHORITY\\Authenticated Users:(M)"])("win32 icacls broad principal %s", (p) => {
    const o = win({ icacls: { status: "ran", listing: `<FILE> ${p}` } });
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("icacls");
  });
  test("win32 CLM failure is a finding, fallback proven", () => {
    const o = win({ clm: { languageMode: "ConstrainedLanguage", ok: false } });
    expect(o.verdict).toBe("go");
    expect(o.notes.join()).toContain("ConstrainedLanguage");
    expect(String(o.numbers.fallback)).toContain("proven");
  });
  test("cleanedUp false is no-go", () => {
    expect(mac(kc({ cleanedUp: false })).verdict).toBe("no-go");
    expect(win({ dpapi: dp({ cleanedUp: false }) }).verdict).toBe("no-go");
  });
  test("dpapi: 5 s is fine under the 20 s timeout; 20 s is no-go; errors surface in notes", () => {
    expect(win({ dpapi: dp({ maxMs: 5400 }) }).verdict).toBe("go");
    expect(win({ dpapi: dp({ maxMs: 20000 }) }).verdict).toBe("no-go");
    const o = win({ dpapi: dp({ steps: { ...steps, roundTrip: false }, errors: ["roundTrip: powershell DPAPI step failed (exit 1)"] }) });
    expect(o.notes.some((n) => n.includes("dpapi error: roundTrip: powershell DPAPI step failed"))).toBe(true);
  });
  test("scrubErr redacts every value line and truncates", () => {
    const v = "sec\nret";
    expect(scrubErr("failed: sec\nret done", v)).toBe("failed: <VALUE> done");
    expect(scrubErr("a".repeat(500), v).length).toBe(200);
  });
});

describe("private keyring gate (WR-07)", () => {
  const ok = { LOADOUT_PRIVATE_KEYRING: "1", LOADOUT_STOCK_DBUS: "unix:path=/user", DBUS_SESSION_BUS_ADDRESS: "unix:path=/private" };
  test("only a wrapper-made session passes", () => {
    expect(isPrivateKeyring(ok)).toBe(true);
    expect(isPrivateKeyring({ ...ok, LOADOUT_STOCK_DBUS: "" })).toBe(true); // user had no bus; ours differs
  });
  test("hand-set flag, same bus, no bus: refused", () => {
    expect(isPrivateKeyring({ LOADOUT_PRIVATE_KEYRING: "1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/user" })).toBe(false);
    expect(isPrivateKeyring({ ...ok, DBUS_SESSION_BUS_ADDRESS: ok.LOADOUT_STOCK_DBUS })).toBe(false);
    expect(isPrivateKeyring({ ...ok, DBUS_SESSION_BUS_ADDRESS: "" })).toBe(false);
    expect(isPrivateKeyring({ ...ok, LOADOUT_PRIVATE_KEYRING: "0" })).toBe(false);
  });
});

describe("parseStock", () => {
  test("dpkg", () => {
    expect(parseStock.dpkg(1, "")).toBe("not-installed");
    expect(parseStock.dpkg(0, "un \n")).toBe("not-installed");
    expect(parseStock.dpkg(0, "ii \n")).toBe("installed");
    expect(parseStock.dpkg(null, "")).toBe("unknown");
  });
  test("apt candidate", () => {
    expect(parseStock.candidate("libsecret-tools:\n  Installed: (none)\n  Candidate: 0.21.7-2build1\n")).toBe("0.21.7-2build1");
    expect(parseStock.candidate("Candidate: (none)")).toBe("none");
    expect(parseStock.candidate("")).toBe("unknown");
  });
});
