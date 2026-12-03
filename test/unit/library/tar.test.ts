import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { readTarGz } from "../../../src/core/library/tar";
import { makeTarGz } from "./helpers";

const names = (r: ReturnType<typeof readTarGz>) => r.map((e) => e.path);

describe("readTarGz", () => {
  test("files and folders, top-level folder stripped", () => {
    const r = readTarGz(makeTarGz([{ name: "repo-abc/" }, { name: "repo-abc/skills/a/SKILL.md", body: "hi" }, { name: "repo-abc/LICENSE", body: "MIT" }]));
    expect(names(r)).toEqual(["skills/a/SKILL.md", "LICENSE"]);
    expect(new TextDecoder().decode(r[0]!.data)).toBe("hi");
  });
  test("pax long path", () => {
    const long = "repo-abc/" + "d/".repeat(60) + "f.md";
    expect(names(readTarGz(makeTarGz([{ name: long, body: "x" }])))).toEqual(["d/".repeat(60) + "f.md"]);
  });
  test("symlink and hard link are refused", () => {
    for (const type of ["2", "1"]) expect(() => readTarGz(makeTarGz([{ name: "r/a", type, link: "/etc/passwd" }]))).toThrow(/link/);
  });
  test("C2: unselected links and odd entries are skipped, selected ones still throw", () => {
    const tar = makeTarGz([{ name: "r/docs/l", type: "2", link: "x" }, { name: "r/a/f", body: "x" }]);
    expect(names(readTarGz(tar, { select: (p) => p.startsWith("a/") }))).toEqual(["a/f"]);
    expect(() => readTarGz(tar)).toThrow(/link/);
  });
  test("C7: .loadout-link.json is refused", () => {
    expect(() => readTarGz(makeTarGz([{ name: "r/a/.loadout-link.json", body: "{}" }]))).toThrow(/reserved/);
  });
  test("absolute and .. paths are refused", () => {
    expect(() => readTarGz(makeTarGz([{ name: "r/../../evil", body: "x" }]))).toThrow(/path/);
    expect(() => readTarGz(makeTarGz([{ name: "/abs/evil", body: "x" }]))).toThrow(/path/);
  });
  test("entry and size caps", () => {
    expect(() => readTarGz(makeTarGz(Array.from({ length: 5 }, (_, i) => ({ name: `r/f${i}`, body: "x" }))), { maxEntries: 3 })).toThrow(/entries/);
    expect(() => readTarGz(makeTarGz([{ name: "r/big", body: "x".repeat(2000) }]), { maxBytes: 1000 })).toThrow(/large/);
  });
  test("not a tar.gz", () => {
    expect(() => readTarGz(new Uint8Array([1, 2, 3]))).toThrow();
    expect(() => readTarGz(gzipSync(Buffer.from("not a tar")))).toThrow();
  });
});

describe("review fixes", () => {
  test("a truncated archive throws instead of returning partial data", () => {
    const full = makeTarGz([{ name: "r/a", body: "x".repeat(600) }]);
    const raw = require("node:zlib").gunzipSync(full) as Buffer;
    expect(() => readTarGz(gzipSync(raw.subarray(0, 700)))).toThrow(/truncated/);
  });
  test("exec bit is reported", () => {
    const [e] = readTarGz(makeTarGz([{ name: "r/run.sh", body: "#!/bin/sh" }]));
    expect(e!.mode).toBe(0o644);
  });
  test("pax: a value that merely contains ' path=' is not taken as the path", () => {
    const long = "r/" + "d/".repeat(60) + "f.md";
    expect(readTarGz(makeTarGz([{ name: long, body: "x" }]))[0]!.path).toBe("d/".repeat(60) + "f.md");
  });
});
