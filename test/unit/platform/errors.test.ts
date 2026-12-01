import { describe, expect, test } from "bun:test";
import path from "node:path";
import { LoadoutError } from "../../../src/platform/errors";
import { pathFor, realOs } from "../../../src/platform/paths";

describe("LoadoutError", () => {
  test("LO-501 carries code, failOpen, context and formatted message", () => {
    const e = new LoadoutError("LO-501", "lock busy", { path: "/x.lock", pid: 42 });
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(LoadoutError);
    expect(e.code).toBe("LO-501");
    expect(e.failOpen).toBe(true);
    expect(e.context).toEqual({ path: "/x.lock", pid: 42 });
    expect(e.name).toBe("LoadoutError");
    expect(e.message).toBe("LO-501 LOCK_TIMEOUT: lock busy");
  });

  test("LO-502 defaults context to {}", () => {
    const e = new LoadoutError("LO-502", "bad json");
    expect(e.failOpen).toBe(true);
    expect(e.context).toEqual({});
    expect(e.message).toBe("LO-502 STATE_CORRUPT: bad json");
  });

  test("LO-101 is fail-open INVALID_PLAN", () => {
    const e = new LoadoutError("LO-101", "x");
    expect(e.failOpen).toBe(true);
    expect(e.message).toBe("LO-101 INVALID_PLAN: x");
  });

  test("LO-504 LINK_REFUSED fails open, LO-305 asks the user (WR-08)", () => {
    expect(new LoadoutError("LO-504", "x")).toMatchObject({ failOpen: true, message: "LO-504 LINK_REFUSED: x" });
    expect(new LoadoutError("LO-305", "x")).toMatchObject({ failOpen: false, message: "LO-305 NEEDS_USER_CONFIRMATION: x" });
  });

  test("LO-505 SECRETS_BACKEND_ERROR fails open", () => {
    expect(new LoadoutError("LO-505", "x")).toMatchObject({ failOpen: true, message: "LO-505 SECRETS_BACKEND_ERROR: x" });
  });

  test("LO-503 is not fail-open PLATFORM_UNSUPPORTED", () => {
    const e = new LoadoutError("LO-503", "x");
    expect(e.failOpen).toBe(false);
    expect(e.message).toBe("LO-503 PLATFORM_UNSUPPORTED: x");
  });
});

describe("Os contract", () => {
  test("realOs reflects the process", () => {
    const o = realOs();
    expect(o.platform).toBe(process.platform);
    expect(o.cwd).toBe(process.cwd());
  });

  test("pathFor picks win32 or posix", () => {
    expect(pathFor("win32")).toBe(path.win32);
    expect(pathFor("linux")).toBe(path.posix);
    expect(pathFor("darwin")).toBe(path.posix);
  });
});
