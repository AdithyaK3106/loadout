import { expect, test } from "bun:test";
import { TARGETS, compileArgs, hostTarget, outName } from "../../../scripts/build";

test("TARGETS has the 10 ARCH 4.10 names in order", () => {
  expect([...TARGETS]).toEqual([
    "linux-x64", "linux-x64-baseline", "linux-x64-musl", "linux-arm64", "linux-arm64-musl",
    "darwin-x64", "darwin-arm64", "windows-x64", "windows-x64-baseline", "windows-arm64",
  ]);
  expect(new Set(TARGETS).size).toBe(10);
});

test("outName adds .exe only for windows targets", () => {
  expect(outName("probe", "windows-arm64")).toBe("probe-windows-arm64.exe");
  expect(outName("probe", "linux-x64-musl")).toBe("probe-linux-x64-musl");
  expect(TARGETS.filter((t) => outName("p", t).endsWith(".exe"))).toEqual(TARGETS.filter((t) => t.startsWith("windows-")));
});

test("compileArgs builds the bun arguments", () => {
  expect(compileArgs("/e.ts", "/o/p", "linux-x64-musl")).toEqual([
    "build", "--compile", "--minify", "--target=bun-linux-x64-musl", "--outfile=/o/p", "/e.ts",
  ]);
  expect(compileArgs("/e.ts", "/o/p").some((a) => a.startsWith("--target"))).toBe(false);
});

test("hostTarget maps platform and arch", () => {
  expect(hostTarget("linux", "x64")).toBe("linux-x64");
  expect(hostTarget("darwin", "arm64")).toBe("darwin-arm64");
  expect(hostTarget("win32", "x64")).toBe("windows-x64");
  expect(() => hostTarget("freebsd", "x64")).toThrow();
});
