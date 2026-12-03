import { expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { RELEASE_PUBLIC_KEY } from "../../../src/core/release-key";

test("the release key is a real ed25519 SPKI public key (an empty key would disable self-update)", () => {
  const k = createPublicKey({ key: Buffer.from(RELEASE_PUBLIC_KEY, "base64"), format: "der", type: "spki" });
  expect(k.asymmetricKeyType).toBe("ed25519");
});
