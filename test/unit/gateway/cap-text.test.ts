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

test("D4: an embedded resource's text over the cap becomes a placeholder; a real-size image is kept whole", () => {
  const shot = "x".repeat(300_000); // a normal screenshot is far over the text cap
  const r = { content: [{ type: "image", data: shot }, { type: "audio", data: "a".repeat(5000) }, { type: "resource", resource: { uri: "u", text: "y".repeat(5000) } }, { type: "resource", resource: { uri: "v", text: "ok" } }] };
  const { res, cut } = capText(r, 1000);
  const c = res.content as any[];
  expect(cut).toBe(5000);
  expect(c[0]).toEqual({ type: "image", data: shot });
  expect(c[1].data.length).toBe(5000);
  expect(c[2].text).toContain("5000 characters dropped");
  expect(c[3].resource.text).toBe("ok");
});

test("an image over the separate binary limit is still replaced by a placeholder", () => {
  const { res, cut } = capText({ content: [{ type: "image", data: "x".repeat(3_000_000) }] }, 1000);
  expect(cut).toBe(3_000_000);
  expect((res.content as any[])[0].text).toContain("dropped");
});

test("resources share the text budget and binary data shares one total", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ type: "resource", resource: { uri: `u${i}`, text: "r".repeat(7900) } }));
  const { res, cut } = capText({ content: items }, 8000);
  const c = res.content as any[];
  expect(c.filter((x) => x.type === "resource").length).toBe(1);
  expect(cut).toBe(9 * 7900);
  expect(c.at(-1).text).toContain(`${9 * 7900} of ${10 * 7900} characters cut`);
  const imgs = capText({ content: [{ type: "image", data: "x".repeat(1_500_000) }, { type: "image", data: "y".repeat(1_500_000) }] }, 1000);
  expect((imgs.res.content as any[])[0].data.length).toBe(1_500_000);
  expect((imgs.res.content as any[])[1].text).toContain("dropped");
  expect(imgs.cut).toBe(1_500_000);
});
