import { gunzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";

export interface TarEntry { path: string; data: Uint8Array; mode: number }
export interface TarOpts { maxEntries?: number; maxBytes?: number; select?: (path: string) => boolean }

// treeHash ignores this file (platform/links.ts), so content must never carry one.
const LINK_MARKER = ".loadout-link.json";
const MAX_UNPACKED = 200 * 1024 * 1024; // whole archive, decompression-bomb guard
const text = (b: Uint8Array) => new TextDecoder().decode(b).replace(/\0.*$/s, "");
const octal = (b: Uint8Array) => parseInt(text(b).trim() || "0", 8);

// pax records are "<len> <key>=<value>\n", framed by the length (which counts the whole record).
function paxPath(body: Uint8Array): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < body.length; ) {
    const sp = body.indexOf(32, i);
    const len = parseInt(new TextDecoder().decode(body.subarray(i, sp)), 10);
    if (sp < 0 || !(len > 0) || i + len > body.length) throw new Error("malformed pax record");
    const rec = new TextDecoder().decode(body.subarray(sp + 1, i + len - 1));
    if (rec.startsWith("path=")) found = rec.slice(5);
    i += len;
  }
  return found;
}

// Regular files only (folders are implied by paths). The top-level folder GitHub adds is stripped.
// Links, absolute paths, `..`, backslashes and drive letters throw: library content is untrusted.
export function readTarGz(gz: Uint8Array, o: TarOpts = {}): TarEntry[] {
  return readTar(gunzipSync(gz, { maxOutputLength: MAX_UNPACKED }), o);
}

// gzip or zstd, told apart by their magic bytes; output is capped either way.
export function readArchive(buf: Uint8Array, o: TarOpts = {}): TarEntry[] {
  if (buf[0] === 0x1f && buf[1] === 0x8b) return readTarGz(buf, o);
  if (buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd) return readTar(zstdDecompressSync(buf, { maxOutputLength: MAX_UNPACKED }), o);
  throw new Error("not a gzip or zstd archive");
}

export function readTar(tar: Uint8Array, o: TarOpts = {}): TarEntry[] {
  const maxEntries = o.maxEntries ?? 2000;
  const maxBytes = o.maxBytes ?? 20 * 1024 * 1024;
  if (tar.length < 512) throw new Error("not a tar archive");
  const out: TarEntry[] = [];
  let bytes = 0;
  let nextPath: string | undefined; // from a pax or GNU long-name record
  for (let off = 0; off + 512 <= tar.length; ) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const sum = h.reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0);
    if (sum !== octal(h.subarray(148, 156))) throw new Error("bad tar header");
    const size = octal(h.subarray(124, 136));
    if (!Number.isSafeInteger(size) || size < 0 || off + 512 + size > tar.length) throw new Error("truncated or malformed archive");
    const type = String.fromCharCode(h[156] || 48);
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      nextPath = paxPath(body) ?? nextPath;
      continue;
    }
    if (type === "L") {
      nextPath = text(body);
      continue;
    }
    if (type === "g") continue;
    const prefix = text(h.subarray(345, 500));
    const raw = nextPath ?? (prefix ? `${prefix}/${text(h.subarray(0, 100))}` : text(h.subarray(0, 100)));
    nextPath = undefined;
    const rel = raw.split("/").slice(1).join("/").replace(/\/$/, "");
    // Unselected entries are skipped before any safety check: one link elsewhere in a repo must not abort the sync.
    if (!rel || (o.select && !o.select(rel))) continue;
    if (type === "1" || type === "2") throw new Error(`archive contains a link: ${raw}`);
    if (type !== "0" && type !== "5") throw new Error(`unsupported archive entry type ${type}: ${raw}`);
    if (raw.startsWith("/") || raw.includes("\\") || raw.includes("\0") || /^[a-zA-Z]:/.test(raw) || raw.split("/").includes("..")) throw new Error(`unsafe archive path: ${raw}`);
    if (type === "5") continue;
    if (rel.split("/").includes(LINK_MARKER)) throw new Error(`archive contains a reserved file name: ${raw}`);
    if (out.length + 1 > maxEntries) throw new Error(`archive has more than ${maxEntries} entries`);
    bytes += size;
    if (bytes > maxBytes) throw new Error(`archive content is too large (over ${maxBytes} bytes)`);
    out.push({ path: rel, data: body, mode: octal(h.subarray(100, 108)) });
  }
  return out;
}

const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
function header(name: string, size: number, type: "0" | "x", mode: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write(mode.toString(8).padStart(7, "0") + "\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write("ustar\0" + "00", 257);
  h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}

// Regular files only. Every path gets the one top folder that readTar strips again.
export function writeTar(files: { path: string; data: Uint8Array; mode?: number }[], top = "loadout-bundle"): Buffer {
  const parts: Buffer[] = [];
  for (const f of files) {
    const name = `${top}/${f.path}`;
    const body = Buffer.from(f.data);
    if (Buffer.byteLength(name) > 100) {
      const rec = ` path=${name}\n`;
      // The declared length counts its own digits, so settle it by iterating.
      let len = Buffer.byteLength(rec);
      while (String(len).length + Buffer.byteLength(rec) !== len) len = String(len).length + Buffer.byteLength(rec);
      const line = Buffer.from(`${len}${rec}`);
      parts.push(header("pax", line.length, "x", 0o644), pad(line));
    }
    parts.push(header(name.slice(0, 100), body.length, "0", f.mode ?? 0o644), pad(body));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export const zstdPack = (tar: Uint8Array): Buffer => zstdCompressSync(tar);
