import { expect, test } from "bun:test";
import { capText } from "../../../src/gateway/handlers";

test("DOGFOOD #66: downstream text over the cap is cut across items, with a note; short or non-text results pass unchanged", () => {
  const r = { content: [{ type: "text", text: "a".repeat(600) }, { type: "image", data: "x" }, { type: "text", text: "b".repeat(600) }], isError: false };
  const { res, cut } = capText(r, 1000);
  const c = res.content as any[];
  expect(cut).toBe(200);
  expect(c[0].text.length).toBe(600);
  expect(c[1]).toEqual({ type: "image", data: "x" });
  expect(c[2].text).toBe("b".repeat(400));
  expect(c[3].text).toContain("200 of 1200 characters cut");
  expect(res.isError).toBe(false);
  const short = { content: [{ type: "text", text: "ok" }] };
  expect(capText(short, 1000)).toEqual({ res: short, cut: 0 });
  expect(capText({ structuredContent: {} }, 1000).cut).toBe(0);
});

test("DOGFOOD #80: structuredContent over the cap is dropped; with no text beside it, a cut copy is sent as text", () => {
  const big = { data: "x".repeat(5000) };
  const a = capText({ content: [{ type: "text", text: "ok" }], structuredContent: big }, 1000);
  expect(a.res.structuredContent).toBeUndefined();
  expect(a.cut).toBeGreaterThan(0);
  expect(JSON.stringify(a.res).length).toBeLessThan(1500);
  const b = capText({ content: [], structuredContent: big }, 1000);
  expect((b.res.content as any[])[0].text).toStartWith('{"data":"xxx');
  expect(JSON.stringify(b.res).length).toBeLessThan(1500);
  const small = { content: [], structuredContent: { a: 1 } };
  expect(capText(small, 1000)).toEqual({ res: small, cut: 0 });
});
