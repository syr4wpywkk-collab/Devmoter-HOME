import { gzipSync } from "node:zlib";

export interface TarEntry {
  path: string;
  content: Buffer | string;
  mode?: number;
}

function field(buf: Buffer, offset: number, length: number, value: string): void {
  buf.write(value.slice(0, length), offset, length, "utf8");
}

function octal(buf: Buffer, offset: number, length: number, value: number): void {
  field(buf, offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
}

function splitName(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: "" };
  const cut = path.lastIndexOf("/", 155);
  const prefix = path.slice(0, cut);
  const name = path.slice(cut + 1);
  if (cut <= 0 || Buffer.byteLength(prefix) > 155 || Buffer.byteLength(name) > 100) throw new Error(`path too long for tar: ${path}`);
  return { name, prefix };
}

/** Minimal POSIX ustar writer (regular files only), gzip-compressed, fixed mtime for reproducible archives. */
export function createTarGz(entries: TarEntry[], mtime = 0): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of [...entries].sort((a, b) => a.path.localeCompare(b.path))) {
    if (entry.path.startsWith("/") || entry.path.split("/").includes("..")) throw new Error(`unsafe tar path: ${entry.path}`);
    const data = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content;
    const header = Buffer.alloc(512);
    const { name, prefix } = splitName(entry.path);
    field(header, 0, 100, name);
    octal(header, 100, 8, entry.mode ?? 0o644);
    octal(header, 108, 8, 0);
    octal(header, 116, 8, 0);
    octal(header, 124, 12, data.length);
    octal(header, 136, 12, mtime);
    header.fill(" ", 148, 156);
    field(header, 156, 1, "0");
    field(header, 257, 6, "ustar\0");
    field(header, 263, 2, "00");
    field(header, 345, 155, prefix);
    let sum = 0;
    for (const byte of header) sum += byte;
    field(header, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}
