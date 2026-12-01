export const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32

export function newId(prefix: "rq" | "pl"): string {
  const b = crypto.getRandomValues(new Uint8Array(10));
  return `${prefix}_${Array.from(b, (x) => ALPHABET[x & 31]).join("")}`;
}
