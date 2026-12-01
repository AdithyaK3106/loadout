import { gzipSync } from "node:zlib";

type Ent = { name: string; body?: string; type?: string; link?: string };

function header(name: string, size: number, type: string, link = "", prefix = ""): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write(link, 157, 100);
  h.write("ustar\0" + "00", 257);
  h.write(prefix, 345, 155);
  const sum = [...h].reduce((a, b) => a + b, 0);
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}
const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);

// Builds a .tar.gz. A name over 100 bytes is written as a pax `path` record, like GitHub does.
export function makeTarGz(ents: Ent[]): Uint8Array {
  const parts: Buffer[] = [];
  for (const e of ents) {
    const body = Buffer.from(e.body ?? "");
    const type = e.type ?? (e.name.endsWith("/") ? "5" : "0");
    if (Buffer.byteLength(e.name) > 100) {
      const rec = ` path=${e.name}\n`;
      const line = `${String(rec.length + String(rec.length).length)}${rec}`;
      parts.push(header("pax", Buffer.byteLength(line), "x"), pad(Buffer.from(line)));
      parts.push(header(e.name.slice(0, 50), body.length, type, e.link));
    } else parts.push(header(e.name, type === "0" ? body.length : 0, type, e.link));
    if (type === "0") parts.push(pad(body));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}
