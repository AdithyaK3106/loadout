// The release build bakes the tag in (scripts/release-build.ts); a dev run says so.
export const VERSION = process.env.LOADOUT_BUILD_VERSION ?? "0.3.0-dev";
