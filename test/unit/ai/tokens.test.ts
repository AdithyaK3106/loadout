import { afterEach, expect, test } from "bun:test";
import { createToken, takeToken, TOKEN_MS } from "../../../src/core/ai/tokens";
import { clean, sandbox } from "../../helpers/ai";

afterEach(clean);

test("a token works once, for the exact plan it was made for", async () => {
  const { home } = sandbox();
  const t = await createToken(home, "fix", { steps: ["a"] });
  expect(await takeToken(home, "fix", t, { steps: ["a", "b"] })).toBe("changed");
  expect(await takeToken(home, "fix", t, { steps: ["a"] })).toBe("unknown"); // a wrong try burns it
  const u = await createToken(home, "fix", { steps: ["a"] });
  expect(await takeToken(home, "review", u, { steps: ["a"] })).toBe("unknown");
  const v = await createToken(home, "fix", { steps: ["a"] });
  expect(await takeToken(home, "fix", v, { steps: ["a"] })).toBe("ok");
  expect(await takeToken(home, "fix", v, { steps: ["a"] })).toBe("unknown");
});

test("a token expires after ten minutes", async () => {
  const { home } = sandbox();
  const t = await createToken(home, "fix", 1, 1000);
  expect(await takeToken(home, "fix", t, 1, 1000 + TOKEN_MS + 1)).toBe("expired");
  const u = await createToken(home, "fix", 1, 1000);
  expect(await takeToken(home, "fix", u, 1, 1000 + TOKEN_MS - 1)).toBe("ok");
});
