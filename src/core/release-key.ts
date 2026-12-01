// The public half of the release signing key (ed25519, SPKI DER in base64). Empty until the owner runs
// `bun scripts/release-keygen.ts` (docs/RELEASING.md); a build without it refuses to self-update.
export const RELEASE_PUBLIC_KEY = "MCowBQYDK2VwAyEA79Agils8BqMBvuh1o1PcFV9kZ5H5cjvaojT0sa18mjo=";
