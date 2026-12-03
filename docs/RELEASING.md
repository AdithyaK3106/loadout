# Releasing

## Two repositories
Development happens in the private repository. Releases come from the public one, `AdithyaK3106/loadout`, which holds only an exported copy. **Never push a `v*` tag to the private repository**: its copy of the release workflow would publish there.

For each release, with the private tree committed and a clone of the public repo beside it:

1. `bun scripts/export-public.ts ../loadout-public --author-email <your GitHub noreply address>`. It fails, leaving the clone empty, if private strings remain; it sets that address as the clone's `user.email`.
2. In the public clone, `git add -A -f` (a few tracked test recordings match `.gitignore`), review `git status` and the diff, commit with the noreply address, push, and wait for CI to be green.
3. Tag in the public clone only.

## Once: the signing key
`bun scripts/release-keygen.ts` writes a private key outside the repo and prints what to do: add it as a secret of the public repository `LOADOUT_SIGNING_KEY` and paste the public half into `src/core/release-key.ts`. Until then releases are unsigned and `loadout ai update` refuses to run. Once the public key is committed, a release build without the matching secret fails.

## Each release
CI's `clean-install` job installs the built binary with the real install script on a fresh Linux, macOS and Windows machine and uninstalls it again (`bun scripts/clean-install.ts`).

Each release carries `manifest.json`, `manifest.json.sig` and `sbom.cdx.json` (CycloneDX list of bundled dependencies).

1. `main` is green in both repositories: `bun run typecheck`, `bun test`, and the CI run for the latest commit on all three systems (`gh run list --limit 1`).
2. Run the live checks you care about (they cost a few cents each and need `CLAUDE_CODE_OAUTH_TOKEN` and `COST_CAP_USD`): `bun run spike E2E-slice17` (clean machine), `E2E-slice10`, `E2E-slice11`, `E2E-slice24`, and `bun run spike E2E-routing --capture` for the routing numbers.
3. Update the version text in `README.md` if the status changed, and add a scorecard entry.
4. In the public clone, tag and push: `git tag v0.2.1 && git push origin v0.2.1`. The `release` workflow builds all ten targets, writes `SHA256SUMS` and `manifest.json`, and publishes a release titled beta (not a GitHub pre-release: `releases/latest` would skip it). Nothing is published by any other step.
5. Clean-machine checklist (by hand, once per system, on a machine that never had loadout):
   - run the installer script for that system against the release,
   - `loadout doctor` shows no failures,
   - `loadout library sync && loadout registry build`, restart Claude Code,
   - a task prompt shows the loadout message and links a skill; `/loadout-why` explains it; ending the session removes the links,
   - `loadout uninstall` leaves `settings.json` with the same settings as before install (it may be reformatted, and a `.bak` stays).
6. Note the result for each system in `docs/SCORECARD.md`.

## npm packages (optional, after the GitHub release)
`getloadout` is a small shim; the binary comes from `getloadout-linux-x64`, `getloadout-darwin-arm64` or `getloadout-win32-x64`. Nothing publishes them automatically.

1. `gh release download vX.Y.Z -R AdithyaK3106/loadout -D dist/release` with `dist/release` empty or absent
2. `bun scripts/npm-pack.ts vX.Y.Z` (checks the version and `SHA256SUMS`, writes `dist/npm/`).
3. `npm login`, then publish the three platform folders first and the wrapper last: `npm publish dist/npm/getloadout-linux-x64`, then the other two, then `npm publish dist/npm/getloadout`. A prerelease version needs `--tag beta` on each. Publish Linux and macOS from Linux or macOS: Windows loses the executable bit.

Install scripts honor `LOADOUT_VERSION`, `LOADOUT_INSTALL_DIR`, `LOADOUT_BASE_URL` (for a mirror or a test server) and `HTTPS_PROXY`.
