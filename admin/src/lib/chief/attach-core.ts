// The Chief of Staff page's chat, attachments, pure (attach-core.test.ts), and safe in the browser: no Node imports.
// Pictures, videos and other files in a message, the chief's (copied in by the CLI from a file on this server) and
// people's (sent from the page in parts). What a file is comes from its first bytes, never its name: PNG, JPEG, GIF,
// WebP and AVIF pictures and MP4, WebM and QuickTime videos are shown; anything else (an SVG and HTML too, whatever
// their names say) is a plain file, kept as `.bin` and only ever downloaded (application/octet-stream, attachment),
// never shown or opened by the page. Kept under a generated id (ATTACHMENT_ID_RE) in a store outside the repository,
// served by that id only. The limits, the type check, the sizes read from a file's head, the Range header, what is
// removed when the store is full, and how the page and the CLI name them are here. See AGENTS.md "Chief of Staff page,
// step 3".

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

// ─── Limits ─────────────────────────────────────────────────────────────────

export const ATTACH_LIMITS = {
  /** a picture */
  imageBytes: 25 * MiB,
  /** a video */
  videoBytes: 500 * MiB,
  /** any other file (a PDF, an archive, a document…): downloaded, never shown */
  fileBytes: 200 * MiB,
  /** attachments in one message */
  perMessage: 10,
  /** the store, every attachment kept (uploads under way count their whole size) */
  storeBytes: 20 * GiB,
  /** when the store is full, only attachments of messages older than this are removed to make room, oldest first */
  evictAfterDays: 90,
  /** refused (507) while the store's volume would have less than this free */
  freeFloorBytes: 5 * GiB,
  /** a part of a person's upload, unless CHIEF_ATTACH_PART_BYTES says otherwise: under the 10 MB Next's proxy takes */
  partBytes: 4 * MiB,
  /** the largest part: Next's proxy cuts a request's body past 10 MB without a word */
  maxPartBytes: 8 * MiB,
  /** uploads a person has under way at once */
  openUploadsPerPerson: 20,
  /** uploads a person starts in an hour */
  uploadsPerHour: 120,
  /** an upload not completed, or completed and never sent with a message, is removed this long after it started */
  orphanMs: 24 * 3_600_000,
  /** a file in the store with no record (the CLI stopped mid-copy) is removed once this old */
  strayMs: 3_600_000,
  /** how often the sweeper runs (the live admin's) */
  sweepMs: 10 * 60_000,
  /** a label (the file's original name), in characters */
  labelChars: 120,
  /** what the type check and the sizes read from a file's start */
  headBytes: 256 * KiB,
  /** the most of an MP4 or MOV's `moov` box read for its size and duration */
  moovBytes: 16 * MiB,
  /** an upload's announcement, in bytes of JSON */
  createBytes: 2 * KiB,
} as const;

// ─── What is allowed ────────────────────────────────────────────────────────

export const MEDIA = {
  "image/png": { kind: "image", ext: "png", name: "PNG" },
  "image/jpeg": { kind: "image", ext: "jpg", name: "JPEG" },
  "image/gif": { kind: "image", ext: "gif", name: "GIF" },
  "image/webp": { kind: "image", ext: "webp", name: "WebP" },
  "image/avif": { kind: "image", ext: "avif", name: "AVIF" },
  "video/mp4": { kind: "video", ext: "mp4", name: "MP4" },
  "video/webm": { kind: "video", ext: "webm", name: "WebM" },
  "video/quicktime": { kind: "video", ext: "mov", name: "QuickTime (MOV)" },
} as const;

export type MediaMime = keyof typeof MEDIA;
export type MediaKind = "image" | "video";
export const isMediaMime = (s: unknown): s is MediaMime => typeof s === "string" && Object.hasOwn(MEDIA, s);
/** The extensions a stored picture or video may have (never the sender's: the detected type's). */
export const MEDIA_EXTS = Object.values(MEDIA).map((m) => m.ext);

/** Anything that isn't a picture or a video of MEDIA: served as these bytes, only ever downloaded. */
export const FILE_MIME = "application/octet-stream";
/** A file's extension in the store: ours, never the sender's (so nothing opens it for what its name says). */
export const FILE_EXT = "bin";
export type AttachKind = MediaKind | "file";
export type AttachMime = MediaMime | typeof FILE_MIME;
/** Every extension a stored attachment may have. */
export const ATTACH_EXTS = [...MEDIA_EXTS, FILE_EXT];

/** The most a file of this kind may be. */
export const maxBytesOf = (kind: AttachKind) => (kind === "image" ? ATTACH_LIMITS.imageBytes : kind === "video" ? ATTACH_LIMITS.videoBytes : ATTACH_LIMITS.fileBytes);
/** The most any attachment may be (its kind is known from its bytes only): what an upload's announcement is held to. */
export const ATTACH_MAX_BYTES = Math.max(ATTACH_LIMITS.imageBytes, ATTACH_LIMITS.videoBytes, ATTACH_LIMITS.fileBytes);
/** "a picture is 25 MiB at most, a video 500 MiB, any other file 200 MiB". */
export const LIMITS_WORDS = `a picture is ${formatBytes(ATTACH_LIMITS.imageBytes)} at most, a video ${formatBytes(ATTACH_LIMITS.videoBytes)}, any other file ${formatBytes(ATTACH_LIMITS.fileBytes)}`;

const KIND_WORDS: Record<AttachKind, [string, string]> = { image: ["picture", "pictures"], video: ["video", "videos"], file: ["file", "files"] };

/**
 * What a record says an attachment is, when it holds together: a picture or a video of MEDIA (shown, its kind the
 * type's), or a file (application/octet-stream, stored as .bin: only ever downloaded); with the extension of its stored
 * copy. Null for anything else, which is then never served nor given a path.
 */
export function recordType(a: { kind: string | null; mime: string | null; ext?: string | null }): { kind: AttachKind; mime: AttachMime; ext: string } | null {
  if (a.kind === "file") return a.mime === FILE_MIME && (a.ext === undefined || a.ext === FILE_EXT) ? { kind: "file", mime: FILE_MIME, ext: FILE_EXT } : null;
  if (!isMediaMime(a.mime)) return null;
  const m = MEDIA[a.mime];
  return m.kind === a.kind && (a.ext === undefined || a.ext === m.ext) ? { kind: m.kind, mime: a.mime, ext: m.ext } : null;
}

/** "25 MiB", "1.4 MiB", "812 KiB", "90 bytes". */
export function formatBytes(n: number): string {
  if (n < KiB) return `${n} bytes`;
  if (n < MiB) return `${Math.round(n / KiB)} KiB`;
  if (n < GiB) return `${(n / MiB).toFixed(n < 10 * MiB ? 1 : 0).replace(/\.0$/, "")} MiB`;
  return `${(n / GiB).toFixed(1).replace(/\.0$/, "")} GiB`;
}

/** Why a file of this kind and size can't be attached, or null. */
export function sizeRefusal(kind: AttachKind, size: number): string | null {
  if (size <= 0) return "the file is empty";
  const max = maxBytesOf(kind);
  return size > max ? `a ${kind === "file" ? "file (not a picture or a video)" : KIND_WORDS[kind][0]} is ${formatBytes(max)} at most; this one is ${formatBytes(size)}` : null;
}

// ─── Ids and labels ─────────────────────────────────────────────────────────

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
/** An attachment's id, in its URL and its file's name: `ca_` + 20 random characters (100 bits). */
export const ATTACHMENT_ID_RE = /^ca_[a-z2-7]{20}$/;

export function newAttachmentId(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  return `ca_${Array.from(random(20), (b) => ID_ALPHABET[b % 32]).join("")}`;
}

// controls, format characters (bidi marks, zero-width, tags), line and paragraph separators, private use, lone surrogates
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/gu;

/**
 * A file's original name as a label only (shown, never a path): the unseen characters gone, slashes and backslashes
 * as "_", spaces collapsed, 120 characters at most; "attachment" when nothing is left.
 */
export function attachLabel(raw: string): string {
  const s = raw.normalize("NFC").replace(/\s+/g, " ").replace(UNSEEN, "").replace(/[\\/]/g, "_").replace(/ {2,}/g, " ").trim();
  return [...s].slice(0, ATTACH_LIMITS.labelChars).join("").trim() || "attachment";
}

/** A name in ASCII letters, digits, ".", "_" and "-" only (accents dropped, the rest as "-"), 80 at most. */
function safeStem(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+/, "")
    .slice(0, 80)
    .replace(/[._-]+$/, "");
}

/** The name a download is given: the label in ASCII letters, digits, ".", "_" and "-", with the detected type's extension. */
export function downloadName(label: string, ext: string): string {
  return `${safeStem(label.normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/\.[A-Za-z0-9]{1,5}$/, "")) || "attachment"}.${ext}`;
}

/**
 * The name a file (not a picture or a video) is downloaded under: its label made safe the same way, its own extension
 * kept (a PDF saves as a .pdf: the browser only saves it, as application/octet-stream and attachment, never opens it).
 */
export function fileDownloadName(label: string): string {
  const s = label.normalize("NFKD").replace(/[̀-ͯ]/g, "");
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(s);
  const stem = safeStem(m ? s.slice(0, m.index) : s) || "attachment";
  return m ? `${stem}.${m[1]}` : stem;
}

/** "+2 pictures", "+1 video", "+2 pictures, 1 video, 1 file": what the chat bar's strip says instead of showing them. */
export function attachmentsLine(list: readonly { kind: AttachKind }[]): string {
  if (!list.length) return "";
  const parts = (["image", "video", "file"] as const)
    .map((kind) => [kind, list.filter((a) => a.kind === kind).length] as const)
    .filter(([, n]) => n > 0)
    .map(([kind, n]) => `${n} ${KIND_WORDS[kind][n === 1 ? 0 : 1]}`);
  return `+${parts.join(", ")}`;
}

/** The URL of an attachment's bytes (`download`: saved under its label rather than shown). Ids only, never a path. */
export function attachmentUrl(base: string, id: string, download = false): string {
  if (!ATTACHMENT_ID_RE.test(id)) throw new Error("not an attachment's id");
  return `${base}/api/chief/attachments/${id}${download ? "?download=1" : ""}`;
}

/** An attachment as the page shows it (a file: a chip with its label, size and a Download link, never its bytes). */
export type AttachmentView = {
  id: string;
  kind: AttachKind;
  mime: AttachMime;
  label: string;
  size: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  /** removed: its bytes are gone (the store's room, or lost): a placeholder is shown */
  state: "ready" | "removed";
};

/** "0:07", "1:02:03". */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

// ─── What a file is, from its bytes ─────────────────────────────────────────

export type Detected = { ok: true; mime: MediaMime; kind: MediaKind; ext: string } | { ok: false; why: string };

const ascii = (b: Uint8Array, at: number, len: number) => String.fromCharCode(...b.subarray(at, at + len));
const startsWith = (b: Uint8Array, bytes: readonly number[], at = 0) => b.length >= at + bytes.length && bytes.every((x, i) => b[at + i] === x);
const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32be = (b: Uint8Array, i: number) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];

const ok = (mime: MediaMime): Detected => ({ ok: true, mime, kind: MEDIA[mime].kind, ext: MEDIA[mime].ext });

export const ALLOWED_WORDS = "PNG, JPEG, GIF, WebP and AVIF pictures; MP4, WebM and QuickTime (MOV) videos";
/** Why bytes aren't a picture or a video the chat shows (detectAttachment keeps all but the empty as a file). */
export const REFUSED = {
  empty: "the file is empty",
  svg: "an SVG picture: refused, as an SVG can carry script; export it as PNG",
  html: "HTML (a web page), whatever its name says: not a picture or a video",
  heic: "a HEIC/HEIF picture, which browsers don't show: export it as JPEG or PNG",
  mkv: "a Matroska (MKV) video, which not every browser plays: convert it to MP4 or WebM",
  other: `not a picture or a video this chat shows (${ALLOWED_WORDS})`,
} as const;

/** MP4's brands (ISO base media), as `ftyp` names them. */
const MP4_BRANDS = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso7", "iso8", "iso9", "mp41", "mp42", "mp71", "avc1", "dash", "M4V ", "M4VH", "M4VP", "MSNV", "NDAS", "f4v ", "mmp4"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);
const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1", "mif2"]);
/** QuickTime files from before `ftyp`: their first box. */
const QT_FIRST = new Set(["moov", "wide", "pnot", "mdat"]);

/** The `ftyp` box's brands: the major one first, then the compatible ones. */
function brandsOf(b: Uint8Array): string[] {
  const size = Math.min(u32be(b, 0) || b.length, b.length, 256);
  const out = [ascii(b, 8, 4)];
  for (let i = 16; i + 4 <= size; i += 4) out.push(ascii(b, i, 4));
  return out;
}

/** A WebM or Matroska file's DocType, from the EBML header at its start. */
function docTypeOf(b: Uint8Array): string | null {
  const end = Math.min(b.length, 128);
  for (let i = 4; i + 3 < end; i++) {
    if (b[i] === 0x42 && b[i + 1] === 0x82) {
      const len = b[i + 2] & 0x7f;
      if (b[i + 2] & 0x80 && len > 0 && len < 20) return ascii(b, i + 3, len).replace(/\0+$/, "");
    }
  }
  return null;
}

/**
 * What a file is from its first bytes (at least its first 12; the type check reads ATTACH_LIMITS.headBytes): one of
 * MEDIA, or why not (then a plain file: detectAttachment). The name and the type a browser claims never count.
 */
export function detectMedia(b: Uint8Array): Detected {
  if (!b.length) return { ok: false, why: REFUSED.empty };
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return ok("image/png");
  if (startsWith(b, [0xff, 0xd8, 0xff])) return ok("image/jpeg");
  if (b.length >= 6 && (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a")) return ok("image/gif");
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return ok("image/webp");
  if (b.length >= 12 && ascii(b, 4, 4) === "ftyp") {
    const brands = brandsOf(b);
    const [major] = brands;
    if (AVIF_BRANDS.has(major) || ((major === "mif1" || major === "msf1" || major === "miaf") && brands.some((x) => AVIF_BRANDS.has(x)))) return ok("image/avif");
    if (major === "qt  ") return ok("video/quicktime");
    if (HEIF_BRANDS.has(major)) return { ok: false, why: REFUSED.heic };
    if (brands.some((x) => MP4_BRANDS.has(x))) return ok("video/mp4");
    return { ok: false, why: REFUSED.other };
  }
  if (b.length >= 8 && QT_FIRST.has(ascii(b, 4, 4)) && u32be(b, 0) >= 8) return ok("video/quicktime");
  if (startsWith(b, [0x1a, 0x45, 0xdf, 0xa3])) {
    const doc = docTypeOf(b);
    if (doc === "webm") return ok("video/webm");
    return { ok: false, why: doc === "matroska" ? REFUSED.mkv : REFUSED.other };
  }
  // text: a BOM, then spaces, then what starts it
  const text = new TextDecoder("utf-8", { fatal: false }).decode(b.subarray(0, 2048)).replace(/^﻿/, "").trimStart().toLowerCase();
  if (text.startsWith("<")) {
    if (/<svg[\s>]/.test(text) || text.includes("<!doctype svg")) return { ok: false, why: REFUSED.svg };
    if (/^<(!doctype html|html|head|body|script|iframe|meta|div|!--)/.test(text) || text.includes("<html")) return { ok: false, why: REFUSED.html };
  }
  return { ok: false, why: REFUSED.other };
}

/** Why something that looks like a picture or a video is kept as a plain file instead (said by the CLI). */
export const AS_FILE: Partial<Record<keyof typeof REFUSED, string>> = {
  svg: "an SVG picture, which can carry script, is never shown: export it as PNG to show it",
  html: "HTML (a web page), whatever its name says, is never shown",
  heic: "a HEIC/HEIF picture, which browsers don't show: export it as JPEG or PNG to show it",
  mkv: "a Matroska (MKV) video, which not every browser plays: convert it to MP4 or WebM to show it",
};

/** What an attachment is: a picture or a video the chat shows, or else a file; only the empty is refused. */
export type Classified =
  | { ok: true; kind: MediaKind; mime: MediaMime; ext: string }
  | { ok: true; kind: "file"; mime: typeof FILE_MIME; ext: typeof FILE_EXT; note: string | null }
  | { ok: false; why: string };

/**
 * What an attachment is, from its first bytes (as detectMedia): a picture or a video of MEDIA, shown; anything else a
 * file, stored as .bin and only ever downloaded as application/octet-stream (HTML and SVG among them, whatever their
 * names: never served as a picture). `note` says why one that looks like a picture or a video isn't shown.
 */
export function detectAttachment(b: Uint8Array): Classified {
  const d = detectMedia(b);
  if (d.ok) return d;
  if (!b.length) return d;
  const key = (Object.keys(REFUSED) as (keyof typeof REFUSED)[]).find((k) => REFUSED[k] === d.why);
  return { ok: true, kind: "file", mime: FILE_MIME, ext: FILE_EXT, note: (key && AS_FILE[key]) ?? null };
}

// ─── Sizes, from a file's head ──────────────────────────────────────────────

export type Size = { width: number; height: number };
const size = (width: number, height: number): Size | null => (width > 0 && height > 0 && width < 100_000 && height < 100_000 ? { width, height } : null);

/** A JPEG's EXIF orientation (1 to 8), from its APP1 segment; 1 when it has none. */
function jpegOrientation(b: Uint8Array, at: number, len: number): number {
  if (ascii(b, at, 6) !== "Exif\0\0") return 1;
  const t = at + 6;
  const le = ascii(b, t, 2) === "II";
  const r16 = (i: number) => (le ? u16le(b, i) : u16be(b, i));
  const r32 = (i: number) => (le ? (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + b[i + 3] * 0x1000000 : u32be(b, i));
  const ifd = t + r32(t + 4);
  if (ifd + 2 > at + len || ifd + 2 > b.length) return 1;
  const n = r16(ifd);
  for (let k = 0; k < n && k < 64; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > b.length) break;
    if (r16(e) === 0x0112) {
      const o = r16(e + 8);
      return o >= 1 && o <= 8 ? o : 1;
    }
  }
  return 1;
}

/** A picture's width and height as shown (a JPEG's EXIF rotation applied), from its head; null when not found there. */
export function imageSize(b: Uint8Array, mime: MediaMime): Size | null {
  try {
    if (mime === "image/png") return b.length >= 24 && ascii(b, 12, 4) === "IHDR" ? size(u32be(b, 16), u32be(b, 20)) : null;
    if (mime === "image/gif") return b.length >= 10 ? size(u16le(b, 6), u16le(b, 8)) : null;
    if (mime === "image/webp") {
      const chunk = ascii(b, 12, 4);
      if (chunk === "VP8 " && b.length >= 30) return size(u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff);
      if (chunk === "VP8L" && b.length >= 25) return size(1 + (((b[22] & 0x3f) << 8) | b[21]), 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)));
      if (chunk === "VP8X" && b.length >= 30) return size(1 + u24le(b, 24), 1 + u24le(b, 27));
      return null;
    }
    if (mime === "image/avif") {
      for (let i = 4; i + 16 <= b.length; i++) if (b[i] === 0x69 && ascii(b, i, 4) === "ispe") return size(u32be(b, i + 8), u32be(b, i + 12));
      return null;
    }
    if (mime === "image/jpeg") {
      let orientation = 1;
      for (let i = 2; i + 9 < b.length; ) {
        if (b[i] !== 0xff) return null;
        const marker = b[i + 1];
        if (marker === 0xff) {
          i++;
          continue;
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          i += 2;
          continue;
        }
        const len = u16be(b, i + 2);
        if (marker === 0xe1) orientation = Math.max(orientation, jpegOrientation(b, i + 4, len - 2));
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          const s = size(u16be(b, i + 7), u16be(b, i + 5));
          return s && orientation >= 5 ? { width: s.height, height: s.width } : s;
        }
        i += 2 + len;
      }
    }
  } catch {
    /* a short or odd head: no size */
  }
  return null;
}

export type VideoInfo = { width: number | null; height: number | null; durationMs: number | null };
const NO_INFO: VideoInfo = { width: null, height: null, durationMs: null };

/** An ISO box at `at` of `b` (`end`: where its parent ends): its type and where its content starts and ends. */
function boxAt(b: Uint8Array, at: number, end: number): { type: string; from: number; to: number } | null {
  if (at + 8 > end) return null;
  let len = u32be(b, at);
  let from = at + 8;
  if (len === 1) {
    if (at + 16 > end) return null;
    len = u32be(b, at + 8) * 0x1_0000_0000 + u32be(b, at + 12);
    from = at + 16;
  } else if (len === 0) len = end - at;
  if (len < from - at || at + len > end) return null;
  return { type: ascii(b, at + 4, 4), from, to: at + len };
}

function* boxes(b: Uint8Array, from: number, to: number) {
  for (let at = from, n = 0; n < 512; n++) {
    const box = boxAt(b, at, to);
    if (!box) return;
    yield box;
    at = box.to;
  }
}

/**
 * An MP4 or MOV's size and duration from its `moov` box's content: the movie header's duration, and the first track
 * with a picture (turned a quarter when its matrix says so, as phones record portrait).
 */
export function moovInfo(moov: Uint8Array): VideoInfo {
  const out: VideoInfo = { ...NO_INFO };
  try {
    for (const box of boxes(moov, 0, moov.length)) {
      if (box.type === "mvhd" && box.to - box.from >= 20) {
        const v = moov[box.from];
        const scale = v === 1 ? u32be(moov, box.from + 20) : u32be(moov, box.from + 12);
        const dur = v === 1 ? u32be(moov, box.from + 24) * 0x1_0000_0000 + u32be(moov, box.from + 28) : u32be(moov, box.from + 16);
        if (scale > 0 && dur > 0 && dur !== 0xffffffff) out.durationMs = Math.round((dur / scale) * 1000);
      }
      if (box.type === "trak" && out.width === null) {
        for (const t of boxes(moov, box.from, box.to)) {
          if (t.type !== "tkhd") continue;
          const v = moov[t.from];
          const m = t.from + (v === 1 ? 52 : 40);
          const w = t.from + (v === 1 ? 88 : 76);
          if (w + 8 > t.to) continue;
          const width = u32be(moov, w) >>> 16;
          const height = u32be(moov, w + 4) >>> 16;
          if (!width || !height) continue;
          // (the matrix is a b u / c d v / x y w: a quarter turn has a = 0 and b = ±1 in 16.16)
          const a = u32be(moov, m) | 0;
          const b = u32be(moov, m + 4) | 0;
          const quarter = a === 0 && Math.abs(b) === 0x10000;
          out.width = quarter ? height : width;
          out.height = quarter ? width : height;
        }
      }
    }
  } catch {
    /* an odd box: what was read so far */
  }
  return out;
}

/** An EBML variable-length number at `i`: its value (null: unknown size, all ones) and length in bytes. */
function vint(b: Uint8Array, i: number, keepMarker = false): { value: number | null; len: number } | null {
  const first = b[i];
  if (first === undefined || first === 0) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || i + len > b.length) return null;
  let value = keepMarker ? first : first & (0xff >> len);
  let ones = (first & (0xff >> len)) === 0xff >> len;
  for (let k = 1; k < len; k++) {
    value = value * 256 + b[i + k];
    if (b[i + k] !== 0xff) ones = false;
  }
  return { value: !keepMarker && ones ? null : value, len };
}

const EBML = { segment: 0x18538067, info: 0x1549a966, tracks: 0x1654ae6b, entry: 0xae, video: 0xe0, scale: 0x2ad7b1, duration: 0x4489, pw: 0xb0, ph: 0xba, cluster: 0x1f43b675 };
const MASTERS = new Set([EBML.segment, EBML.info, EBML.tracks, EBML.entry, EBML.video]);

/** A WebM's size and duration from its head (Info and Tracks come before the first cluster); what isn't there is null. */
export function webmInfo(b: Uint8Array): VideoInfo {
  const out: VideoInfo = { ...NO_INFO };
  let scale = 1_000_000;
  let duration: number | null = null;
  const walk = (from: number, to: number, depth: number): boolean => {
    for (let i = from, n = 0; i < to && n < 4096; n++) {
      const id = vint(b, i, true);
      if (!id) return false;
      const sz = vint(b, i + id.len);
      if (!sz) return false;
      const start = i + id.len + sz.len;
      const end = sz.value === null ? to : Math.min(to, start + sz.value);
      if (id.value === EBML.cluster) return true;
      if (MASTERS.has(id.value!) && depth < 6) {
        if (walk(start, end, depth + 1)) return true;
      } else if (sz.value !== null && sz.value <= 8 && start + sz.value <= b.length) {
        const n2 = sz.value;
        const uint = () => {
          let v = 0;
          for (let k = 0; k < n2; k++) v = v * 256 + b[start + k];
          return v;
        };
        if (id.value === EBML.scale) scale = uint() || scale;
        else if (id.value === EBML.pw && out.width === null) out.width = uint() || null;
        else if (id.value === EBML.ph && out.height === null) out.height = uint() || null;
        else if (id.value === EBML.duration && (n2 === 4 || n2 === 8)) {
          const dv = new DataView(b.buffer, b.byteOffset + start, n2);
          duration = n2 === 4 ? dv.getFloat32(0) : dv.getFloat64(0);
        }
      }
      if (sz.value === null) return false;
      i = end;
    }
    return false;
  };
  try {
    walk(0, b.length, 0);
  } catch {
    /* what was read so far */
  }
  if (duration !== null && Number.isFinite(duration) && duration > 0) out.durationMs = Math.round((duration * scale) / 1_000_000);
  return out;
}

// ─── Range requests ─────────────────────────────────────────────────────────

export type RangeAsk = { kind: "full" } | { kind: "part"; start: number; end: number } | { kind: "unsatisfiable" };

/**
 * A Range header against a file of `size` bytes: one range of bytes (start-end, start-, or the last n with -n) is
 * served as 206; a malformed or out-of-reach one is 416; none, another unit or several ranges is the whole file (200,
 * as RFC 9110 allows: never multipart).
 */
export function parseRange(header: string | null | undefined, size: number): RangeAsk {
  if (!header) return { kind: "full" };
  const m = /^\s*bytes\s*=\s*(.*)$/i.exec(header);
  if (!m) return { kind: "full" };
  const specs = m[1].split(",").map((s) => s.trim());
  if (specs.length > 1 && specs.every(Boolean)) return { kind: "full" };
  const r = /^(\d*)\s*-\s*(\d*)$/.exec(specs[0] ?? "");
  if (!r || (r[1] === "" && r[2] === "") || size <= 0) return { kind: "unsatisfiable" };
  if (r[1] === "") {
    const n = Number(r[2]);
    if (!Number.isSafeInteger(n) || n <= 0) return { kind: "unsatisfiable" };
    return { kind: "part", start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(r[1]);
  if (!Number.isSafeInteger(start) || start >= size) return { kind: "unsatisfiable" };
  const end = r[2] === "" ? size - 1 : Number(r[2]);
  if (!Number.isSafeInteger(end) || end < start) return { kind: "unsatisfiable" };
  return { kind: "part", start, end: Math.min(end, size - 1) };
}

// ─── Room in the store ──────────────────────────────────────────────────────

/** An attachment that may be removed to make room: its id, size and its message's time. */
export type Evictable = { id: string; size: number; messageAt: Date };

/**
 * What to remove so that `incoming` more bytes fit in the store holding `used`: nothing while it fits; else the
 * attachments of messages older than 90 days, the oldest first, until it fits; refused when even all of those won't do.
 */
export function evictionPlan(used: number, incoming: number, candidates: readonly Evictable[], now: Date, cap: number = ATTACH_LIMITS.storeBytes): { ok: true; evict: string[] } | { ok: false; why: string } {
  if (used + incoming <= cap) return { ok: true, evict: [] };
  const before = now.getTime() - ATTACH_LIMITS.evictAfterDays * 86_400_000;
  const old = candidates.filter((c) => c.messageAt.getTime() < before).sort((a, b) => a.messageAt.getTime() - b.messageAt.getTime());
  const evict: string[] = [];
  let left = used;
  for (const c of old) {
    if (left + incoming <= cap) break;
    evict.push(c.id);
    left -= c.size;
  }
  if (left + incoming > cap) {
    return { ok: false, why: `the chat's attachments take ${formatBytes(used)} of ${formatBytes(cap)}, and too few belong to messages older than ${ATTACH_LIMITS.evictAfterDays} days to make room for ${formatBytes(incoming)}` };
  }
  return { ok: true, evict };
}

/** The part size this server uses for people's uploads: CHIEF_ATTACH_PART_BYTES (a multiple of 64 KiB, at most 8 MiB), else 4 MiB. */
export function partBytesOf(env: Record<string, string | undefined>): number {
  const n = Number(env.CHIEF_ATTACH_PART_BYTES);
  return Number.isSafeInteger(n) && n >= 64 * KiB && n <= ATTACH_LIMITS.maxPartBytes && n % (64 * KiB) === 0 ? n : ATTACH_LIMITS.partBytes;
}
