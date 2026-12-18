// Sample files for the attachments' tests (attach-core.test.ts, attach.test.ts), made byte by byte: pictures and
// videos as their formats lay them out (a PNG's IHDR, a JPEG's segments, WebP's chunks, ISO boxes, EBML elements), and
// what must be refused (HTML or SVG under a picture's name, HEIC, MKV). Small real files where a few bytes are one.
// Imported by tests only.

const enc = new TextEncoder();
const cat = (...parts: (Uint8Array | number[] | string)[]) => {
  const list = parts.map((p) => (typeof p === "string" ? enc.encode(p) : p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(list.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of list) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const u16be = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u32be = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u24le = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff];
const b64 = (s: string) => Uint8Array.from(Buffer.from(s, "base64"));

/** A real 1×1 PNG. */
export const PNG_1x1 = b64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==");
/** A real 1×1 GIF. */
export const GIF_1x1 = b64("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
/** A real 1×1 lossless WebP (VP8L). */
export const WEBP_1x1 = b64("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==");

/** A PNG's signature and IHDR of a given size, then `pad` bytes. */
export function png(width: number, height: number, pad = 0): Uint8Array {
  return cat([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], u32be(13), "IHDR", u32be(width), u32be(height), [8, 6, 0, 0, 0], [0, 0, 0, 0], new Uint8Array(pad));
}

/** A JPEG's segments up to its frame header: JFIF, an EXIF orientation when given, a quantisation table, SOF0. */
export function jpeg(width: number, height: number, orientation?: number): Uint8Array {
  const app0 = cat([0xff, 0xe0], u16be(16), "JFIF\0", [1, 1, 0, 0, 1, 0, 1, 0, 0]);
  let app1 = new Uint8Array(0);
  if (orientation) {
    // Exif\0\0, a big-endian TIFF header, IFD0 with one entry: 0x0112 (orientation), SHORT, 1, the value
    const tiff = cat("MM", [0, 42], u32be(8), u16be(1), u16be(0x0112), u16be(3), u32be(1), u16be(orientation), [0, 0], u32be(0));
    const body = cat("Exif\0\0", tiff);
    app1 = cat([0xff, 0xe1], u16be(body.length + 2), body);
  }
  const dqt = cat([0xff, 0xdb], u16be(67), [0], new Uint8Array(64).fill(1));
  const sof = cat([0xff, 0xc0], u16be(11), [8], u16be(height), u16be(width), [1, 1, 0x11, 0]);
  return cat([0xff, 0xd8], app0, app1, dqt, sof, [0xff, 0xd9]);
}

/** A WebP with a VP8X header (an extended one, as with alpha or animation) of a given canvas size. */
export function webpX(width: number, height: number): Uint8Array {
  // (RIFF's sizes are little-endian: the chunk's 10 bytes of data, then the file's after its first 8)
  const chunk = cat("VP8X", [10, 0, 0, 0], [0x10, 0, 0, 0], u24le(width - 1), u24le(height - 1));
  return cat("RIFF", [(chunk.length + 4) & 0xff, 0, 0, 0], "WEBP", chunk);
}

/** An ISO box: its size, type, content. */
export function box(type: string, ...content: (Uint8Array | number[] | string)[]): Uint8Array {
  const body = cat(...content);
  return cat(u32be(body.length + 8), type, body);
}

export const ftyp = (major: string, ...compatible: string[]) => box("ftyp", major, u32be(0x200), ...compatible);

/** An AVIF's head: its ftyp and an image size property (ispe), as its meta box carries it. */
export function avif(width: number, height: number): Uint8Array {
  return cat(ftyp("avif", "mif1", "miaf"), box("meta", [0, 0, 0, 0], box("iprp", box("ipco", box("ispe", [0, 0, 0, 0], u32be(width), u32be(height))))));
}

/** A movie box: a movie header (version 0) of `seconds`, and one track of a picture `width`×`height` (turned a quarter when `rotate`). */
export function moov(width: number, height: number, seconds: number, rotate = false): Uint8Array {
  const mvhd = box("mvhd", [0, 0, 0, 0], u32be(0), u32be(0), u32be(1000), u32be(seconds * 1000), u32be(0x10000), u16be(0x100), new Uint8Array(10), new Uint8Array(36), new Uint8Array(24), u32be(2));
  const one = 0x10000;
  const matrix = rotate ? [0, one, 0, -one >>> 0, 0, 0, 0, 0, 0x40000000] : [one, 0, 0, 0, one, 0, 0, 0, 0x40000000];
  const tkhd = box("tkhd", [0, 0, 0, 3], u32be(0), u32be(0), u32be(1), u32be(0), u32be(seconds * 1000), new Uint8Array(8), u16be(0), u16be(0), u16be(0), u16be(0), ...matrix.map((m) => u32be(m)), u32be(width * one), u32be(height * one));
  return box("moov", mvhd, box("trak", tkhd));
}

/** An MP4 (or a MOV with `brand` "qt  "): ftyp, mdat of `pad` bytes, then the movie box (at the end, as phones write it). */
export function mp4(width: number, height: number, seconds: number, opts: { brand?: string; pad?: number; rotate?: boolean } = {}): Uint8Array {
  const brand = opts.brand ?? "isom";
  return cat(ftyp(brand, brand, "mp41"), box("mdat", new Uint8Array(opts.pad ?? 64)), moov(width, height, seconds, opts.rotate));
}

/** An EBML element: its id's bytes, its size (one byte, or 8 for "unknown"), its content. */
function el(id: number[], content: Uint8Array | number[] | string, unknownSize = false): Uint8Array {
  const body = cat(content);
  if (unknownSize) return cat(id, [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], body);
  if (body.length > 126) return cat(id, [0x40 | (body.length >> 8), body.length & 0xff], body);
  return cat(id, [0x80 | body.length], body);
}

/** A WebM (or `doc` "matroska") with its Info (duration in ms) and one video track, then a cluster. */
export function webm(width: number, height: number, ms: number, doc = "webm"): Uint8Array {
  const header = el([0x1a, 0x45, 0xdf, 0xa3], cat(el([0x42, 0x86], [1]), el([0x42, 0x82], doc), el([0x42, 0x87], [4]), el([0x42, 0x85], [2])));
  const dur = new Uint8Array(4);
  new DataView(dur.buffer).setFloat32(0, ms);
  const info = el([0x15, 0x49, 0xa9, 0x66], cat(el([0x2a, 0xd7, 0xb1], [0x0f, 0x42, 0x40]), el([0x44, 0x89], dur)));
  const video = el([0xe0], cat(el([0xb0], u16be(width)), el([0xba], u16be(height))));
  const tracks = el([0x16, 0x54, 0xae, 0x6b], el([0xae], cat(el([0xd7], [1]), el([0x83], [1]), video)));
  const cluster = el([0x1f, 0x43, 0xb6, 0x75], new Uint8Array(32));
  return cat(header, el([0x18, 0x53, 0x80, 0x67], cat(info, tracks, cluster), true));
}

/** What must never pass for a picture, whatever its name. */
export const HTML_AS_PNG = enc.encode("<!DOCTYPE html>\n<html><body><script>fetch('/api/peer')</script></body></html>");
export const SVG_AS_PNG = enc.encode('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>');
export const SVG_BOM = cat([0xef, 0xbb, 0xbf], "  \n<svg viewBox='0 0 1 1'></svg>");
export const HEIC = cat(ftyp("heic", "mif1", "heic"), box("meta", [0, 0, 0, 0]));
export const MKV = () => webm(640, 360, 1000, "matroska");
