import { generateKeyPairSync } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// Run once, by the release owner. The private key is written outside the repo, readable by you only, and never printed.
const file = process.argv[2] ?? join(homedir(), ".config", "loadout", "release-signing-key.pem");
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
await mkdir(dirname(file), { recursive: true });
await writeFile(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" }); // never overwrites a key
console.log(`private key: ${file} (back it up; losing it means users must reinstall by hand)`);
console.log(`add it to the repository secrets:  gh secret set LOADOUT_SIGNING_KEY < ${file}`);
console.log(`put this in src/core/release-key.ts:\n${publicKey.export({ type: "spki", format: "der" }).toString("base64")}`);
