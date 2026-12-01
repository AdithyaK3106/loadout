import { describe, expect, test } from "bun:test";
import { detectCharset, writeHookOutput } from "../../../src/platform/term";

const d = (platform: NodeJS.Platform, env: Record<string, string | undefined>, cp?: number) =>
  detectCharset({ platform, env }, cp);

describe("detectCharset", () => {
  test("posix", () => {
    expect(d("linux", { LANG: "en_US.UTF-8" })).toBe("utf8");
    expect(d("linux", { LC_ALL: "C.utf8" })).toBe("utf8");
    expect(d("linux", { LANG: "C" })).toBe("ascii");
    expect(d("linux", {})).toBe("ascii");
    expect(d("linux", { LANG: "POSIX", LC_ALL: "" })).toBe("ascii");
    expect(d("darwin", { LANG: "en_US.UTF-8" })).toBe("utf8");
    expect(d("linux", { LC_ALL: "C", LANG: "en_US.UTF-8" })).toBe("ascii");
    expect(d("darwin", { LC_CTYPE: "UTF-8" })).toBe("utf8");
    expect(d("linux", { LC_CTYPE: "C", LANG: "en_US.UTF-8" })).toBe("ascii");
  });
  test("win32", () => {
    expect(d("win32", {}, 65001)).toBe("utf8");
    expect(d("win32", { WT_SESSION: "abc" }, 437)).toBe("utf8");
    expect(d("win32", {}, 437)).toBe("ascii");
    expect(d("win32", {})).toBe("ascii");
    expect(d("win32", { LANG: "en_US.UTF-8" }, 437)).toBe("ascii");
  });
});

describe("writeHookOutput", () => {
  test("one JSON line", () => {
    const out: string[] = [];
    writeHookOutput({ a: 1 }, (s) => out.push(s));
    expect(out).toEqual(['{"a":1}\n']);
  });
  test("undefined prints {}", () => {
    const out: string[] = [];
    writeHookOutput(undefined, (s) => out.push(s));
    expect(out).toEqual(["{}\n"]);
  });
  test("no raw escape bytes", () => {
    const out: string[] = [];
    const v = { msg: "\u001b[31mred" };
    writeHookOutput(v, (s) => out.push(s));
    expect(out[0]).not.toContain("\u001b");
    expect(JSON.parse(out[0] as string)).toEqual(v);
  });
});
