export type LoadoutCode = "LO-101" | "LO-102" | "LO-103" | "LO-104" | "LO-110" | "LO-201" | "LO-202" | "LO-203" | "LO-204" | "LO-301" | "LO-304" | "LO-305" | "LO-401" | "LO-402" | "LO-403" | "LO-404" | "LO-501" | "LO-502" | "LO-503" | "LO-504" | "LO-505" | "LO-506" | "LO-507" | "LO-900";

// Assumption A1 (approved 2026-11-13): failOpen mirrors the ARCH §8.12 Fail open column (formerly Retryable)
export const CODES: Record<LoadoutCode, { name: string; failOpen: boolean }> = {
  "LO-101": { name: "INVALID_PLAN", failOpen: true },
  "LO-102": { name: "REQUEST_UNKNOWN", failOpen: true },
  "LO-103": { name: "REQUEST_EXPIRED", failOpen: true },
  "LO-104": { name: "ALREADY_SUBMITTED", failOpen: true },
  "LO-110": { name: "FORBIDDEN_CALLER", failOpen: true },
  "LO-201": { name: "RUN_STATE", failOpen: false },
  "LO-202": { name: "HANDOFF_INCOMPLETE", failOpen: true },
  "LO-203": { name: "HANDOFF_OUTSIDE_PROJECT", failOpen: false },
  "LO-204": { name: "AGENTS_NOT_READY", failOpen: true },
  "LO-301": { name: "NOT_IN_LOADOUT", failOpen: false },
  "LO-304": { name: "WRITE_NOT_APPROVED", failOpen: false },
  "LO-305": { name: "NEEDS_USER_CONFIRMATION", failOpen: false },
  "LO-401": { name: "DOWNSTREAM_START", failOpen: true },
  "LO-402": { name: "DOWNSTREAM_CALL", failOpen: true },
  "LO-403": { name: "DOWNSTREAM_TIMEOUT", failOpen: true },
  "LO-404": { name: "CAPACITY", failOpen: true },
  "LO-501": { name: "LOCK_TIMEOUT", failOpen: true },
  "LO-502": { name: "STATE_CORRUPT", failOpen: true },
  "LO-503": { name: "PLATFORM_UNSUPPORTED", failOpen: false },
  // Not yet in ARCH §8.12 (row to add): a skill link or copy refused for safety; the session goes on without that skill.
  "LO-504": { name: "LINK_REFUSED", failOpen: true },
  "LO-505": { name: "SECRETS_BACKEND_ERROR", failOpen: true },
  "LO-506": { name: "FETCH_FAILED", failOpen: true },
  "LO-507": { name: "LIBRARY_INTEGRITY", failOpen: true },
  "LO-900": { name: "INTERNAL", failOpen: true },
};

// OS errors with no §8.12 code (ENOSPC, EPERM after retries, ENOENT from spawn) propagate unchanged; the milestone B boundary catches everything (D-11).
export class LoadoutError extends Error {
  readonly code: LoadoutCode;
  readonly failOpen: boolean;
  readonly context: Record<string, unknown>;

  constructor(code: LoadoutCode, detail: string, context: Record<string, unknown> = {}) {
    super(`${code} ${CODES[code].name}: ${detail}`);
    this.name = "LoadoutError";
    this.code = code;
    this.failOpen = CODES[code].failOpen;
    this.context = context;
  }
}
