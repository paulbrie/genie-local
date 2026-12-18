// The attachments' pure rules (attach-core.ts): what a file is from its bytes (never its name), sizes and durations
// from a head, the limits, ids, labels and download names, Range headers, and room in the store.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  ATTACH_LIMITS,
  ATTACHMENT_ID_RE,
  attachLabel,
  attachmentsLine,
  attachmentUrl,
  detectMedia,
  downloadName,
  evictionPlan,
  formatBytes,
  formatDuration,
  imageSize,
  moovInfo,
  newAttachmentId,
  parseRange,
  partBytesOf,
  REFUSED,
  sizeRefusal,
  webmInfo,
} from "./attach-core";
import { avif, GIF_1x1, HEIC, HTML_AS_PNG, jpeg, MKV, moov, mp4, png, PNG_1x1, SVG_AS_PNG, SVG_BOM, webm, WEBP_1x1, webpX } from "./attach-samples";

const MiB = 1024 * 1024;
const text = (s: string) => new TextEncoder().encode(s);

describe("detectMedia: what a file is, from its bytes", () => {
  it("accepts the pictures and videos the chat shows", () => {
    const cases: [Uint8Array, string, string][] = [
      [PNG_1x1, "image/png", "png"],
      [jpeg(900, 1100), "image/jpeg", "jpg"],
      [GIF_1x1, "image/gif", "gif"],
      [WEBP_1x1, "image/webp", "webp"],
      [webpX(1000, 600), "image/webp", "webp"],
      [avif(640, 480), "image/avif", "avif"],
      [mp4(640, 360, 8), "video/mp4", "mp4"],
      [mp4(640, 360, 8, { brand: "qt  " }), "video/quicktime", "mov"],
      [mp4(640, 360, 8, { brand: "mp42" }), "video/mp4", "mp4"],
      [webm(640, 360, 5000), "video/webm", "webm"],
    ];
    for (const [bytes, mime, ext] of cases) {
      const d = detectMedia(bytes);
      assert.ok(d.ok, `${mime}: ${JSON.stringify(d)}`);
      assert.equal(d.mime, mime);
      assert.equal(d.ext, ext);
      assert.equal(d.kind, mime.startsWith("image/") ? "image" : "video");
    }
  });

  it("a QuickTime file from before ftyp (its first box moov or wide) is a MOV", () => {
    const d = detectMedia(moov(320, 240, 2));
    assert.ok(d.ok && d.mime === "video/quicktime");
  });

  it("refuses HTML and SVG renamed .png: the name never counts", () => {
    assert.deepEqual(detectMedia(HTML_AS_PNG), { ok: false, why: REFUSED.html });
    assert.deepEqual(detectMedia(SVG_AS_PNG), { ok: false, why: REFUSED.svg });
    assert.deepEqual(detectMedia(SVG_BOM), { ok: false, why: REFUSED.svg });
    assert.match(REFUSED.svg, /script/);
    assert.deepEqual(detectMedia(text("  <html><head></head></html>")), { ok: false, why: REFUSED.html });
    assert.deepEqual(detectMedia(text("<!-- a comment -->")), { ok: false, why: REFUSED.html });
  });

  it("refuses HEIC, MKV, the empty and everything else, saying what is allowed", () => {
    assert.deepEqual(detectMedia(HEIC), { ok: false, why: REFUSED.heic });
    assert.deepEqual(detectMedia(MKV()), { ok: false, why: REFUSED.mkv });
    assert.deepEqual(detectMedia(new Uint8Array(0)), { ok: false, why: REFUSED.empty });
    for (const other of [text("hello"), text("%PDF-1.7"), Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8]), Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0])]) {
      const d = detectMedia(other);
      assert.ok(!d.ok);
      assert.equal(d.why, REFUSED.other);
    }
    assert.match(REFUSED.other, /PNG, JPEG, GIF, WebP and AVIF.*MP4, WebM and QuickTime/);
    // an ftyp of a brand we don't know (3GP) is refused, not guessed
    assert.ok(!detectMedia(mp4(176, 144, 1, { brand: "3gp4" }).map((x, i) => (i >= 16 && i < 24 ? 0x20 : x))).ok);
  });
});

describe("sizes and durations from a file's head", () => {
  it("pictures: PNG, GIF, WebP (lossless and extended), AVIF, JPEG", () => {
    assert.deepEqual(imageSize(png(1280, 800), "image/png"), { width: 1280, height: 800 });
    assert.deepEqual(imageSize(PNG_1x1, "image/png"), { width: 1, height: 1 });
    assert.deepEqual(imageSize(GIF_1x1, "image/gif"), { width: 1, height: 1 });
    assert.deepEqual(imageSize(WEBP_1x1, "image/webp"), { width: 1, height: 1 });
    assert.deepEqual(imageSize(webpX(1000, 600), "image/webp"), { width: 1000, height: 600 });
    assert.deepEqual(imageSize(avif(640, 480), "image/avif"), { width: 640, height: 480 });
    assert.deepEqual(imageSize(jpeg(900, 1100), "image/jpeg"), { width: 900, height: 1100 });
  });

  it("a JPEG turned by its EXIF orientation is measured as shown", () => {
    assert.deepEqual(imageSize(jpeg(4032, 3024, 6), "image/jpeg"), { width: 3024, height: 4032 });
    assert.deepEqual(imageSize(jpeg(4032, 3024, 3), "image/jpeg"), { width: 4032, height: 3024 });
  });

  it("an odd or cut head gives no size, never a throw", () => {
    assert.equal(imageSize(png(1280, 800).subarray(0, 20), "image/png"), null);
    assert.equal(imageSize(jpeg(10, 10).subarray(0, 30), "image/jpeg"), null);
    assert.equal(imageSize(Uint8Array.from([0xff, 0xd8, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09]), "image/jpeg"), null);
  });

  it("MP4 and MOV: the movie's duration and its track's size, a phone's portrait turned", () => {
    const content = (b: Uint8Array) => b.subarray(8);
    assert.deepEqual(moovInfo(content(moov(1920, 1080, 12))), { width: 1920, height: 1080, durationMs: 12000 });
    assert.deepEqual(moovInfo(content(moov(1920, 1080, 3, true))), { width: 1080, height: 1920, durationMs: 3000 });
    assert.deepEqual(moovInfo(new Uint8Array(5)), { width: null, height: null, durationMs: null });
  });

  it("WebM: size and duration from its Info and Tracks; nothing invented when they're missing", () => {
    assert.deepEqual(webmInfo(webm(640, 360, 5000)), { width: 640, height: 360, durationMs: 5000 });
    assert.deepEqual(webmInfo(text("not a webm at all")), { width: null, height: null, durationMs: null });
  });

  it("durations read as a clock", () => {
    assert.equal(formatDuration(8_000), "0:08");
    assert.equal(formatDuration(125_400), "2:05");
    assert.equal(formatDuration(3_725_000), "1:02:05");
  });
});

describe("limits, ids, labels", () => {
  it("25 MiB a picture, 500 MiB a video, 10 a message, 20 GiB kept, 90 days before room is made", () => {
    assert.equal(ATTACH_LIMITS.imageBytes, 25 * MiB);
    assert.equal(ATTACH_LIMITS.videoBytes, 500 * MiB);
    assert.equal(ATTACH_LIMITS.perMessage, 10);
    assert.equal(ATTACH_LIMITS.storeBytes, 20 * 1024 * MiB);
    assert.equal(ATTACH_LIMITS.evictAfterDays, 90);
    // parts stay under the 10 MB Next's proxy buffers of a request (past it, it truncates without a word)
    assert.ok(ATTACH_LIMITS.maxPartBytes < 10_000_000 && ATTACH_LIMITS.partBytes <= ATTACH_LIMITS.maxPartBytes);
    assert.equal(sizeRefusal("image", 25 * MiB), null);
    assert.match(sizeRefusal("image", 25 * MiB + 1) ?? "", /a picture is 25 MiB at most/);
    assert.equal(sizeRefusal("video", 500 * MiB), null);
    assert.match(sizeRefusal("video", 500 * MiB + 1) ?? "", /500 MiB/);
  });

  it("part sizes: a multiple of 64 KiB up to 8 MiB, else 4 MiB", () => {
    assert.equal(partBytesOf({}), 4 * MiB);
    assert.equal(partBytesOf({ CHIEF_ATTACH_PART_BYTES: String(512 * 1024) }), 512 * 1024);
    assert.equal(partBytesOf({ CHIEF_ATTACH_PART_BYTES: String(9 * MiB) }), 4 * MiB);
    assert.equal(partBytesOf({ CHIEF_ATTACH_PART_BYTES: "1000" }), 4 * MiB);
  });

  it("ids: ca_ and 20 of a-z2-7 (100 bits)", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newAttachmentId()));
    assert.equal(ids.size, 200);
    for (const id of ids) assert.match(id, ATTACHMENT_ID_RE);
    assert.equal(newAttachmentId((n) => new Uint8Array(n)), "ca_aaaaaaaaaaaaaaaaaaaa");
    assert.equal(newAttachmentId((n) => new Uint8Array(n).fill(255)), "ca_77777777777777777777");
    for (const bad of ["../etc/passwd", "ca_AAAAAAAAAAAAAAAAAAAA", "ca_aaaaaaaaaaaaaaaaaaa", "ca_aaaaaaaaaaaaaaaaaaaa/", "ca_aaaaaaaaaaaaaaaaaaa1", "ca_aaaaaaaaaaaaaaaaaaaa.png"]) assert.doesNotMatch(bad, ATTACHMENT_ID_RE);
  });

  it("a label is a name to show, never a path: unseen characters out, separators as _, 120 at most; a download's name is safe", () => {
    assert.equal(attachLabel("Screenshot 2026-12-18.png"), "Screenshot 2026-12-18.png");
    assert.equal(attachLabel("../../etc/passwd"), ".._.._etc_passwd");
    assert.equal(attachLabel("C:\\Users\\x\\pic.png"), "C:_Users_x_pic.png");
    assert.equal(attachLabel("a\u202Egnp.exe"), "agnp.exe");
    assert.equal(attachLabel(""), "attachment");
    assert.equal(attachLabel("x".repeat(300)).length, ATTACH_LIMITS.labelChars);
    assert.equal(downloadName("Screenshot 2026-12-18.png", "png"), "Screenshot-2026-12-18.png");
    assert.equal(downloadName('evil"; filename=x.html', "png"), "evil-filename-x.png");
    assert.equal(downloadName("picture.html", "png"), "picture.png");
    assert.equal(downloadName("...", "jpg"), "attachment.jpg");
  });

  it("the strip's words and the URL by id", () => {
    assert.equal(attachmentsLine([]), "");
    assert.equal(attachmentsLine([{ kind: "image" }]), "+1 picture");
    assert.equal(attachmentsLine([{ kind: "image" }, { kind: "image" }, { kind: "video" }]), "+2 pictures, 1 video");
    assert.equal(attachmentsLine([{ kind: "video" }, { kind: "video" }]), "+2 videos");
    assert.equal(attachmentUrl("/admin", "ca_aaaaaaaaaaaaaaaaaaaa"), "/admin/api/chief/attachments/ca_aaaaaaaaaaaaaaaaaaaa");
    assert.equal(attachmentUrl("", "ca_aaaaaaaaaaaaaaaaaaaa", true), "/api/chief/attachments/ca_aaaaaaaaaaaaaaaaaaaa?download=1");
    assert.equal(formatBytes(1536), "2 KiB");
    assert.equal(formatBytes(1.5 * MiB), "1.5 MiB");
    assert.equal(formatBytes(26 * MiB), "26 MiB");
  });
});

describe("parseRange", () => {
  const size = 1000;
  it("one range: from the start, the middle, open-ended, the last n bytes", () => {
    assert.deepEqual(parseRange("bytes=0-99", size), { kind: "part", start: 0, end: 99 });
    assert.deepEqual(parseRange("bytes=400-599", size), { kind: "part", start: 400, end: 599 });
    assert.deepEqual(parseRange("bytes=900-", size), { kind: "part", start: 900, end: 999 });
    assert.deepEqual(parseRange("bytes=-100", size), { kind: "part", start: 900, end: 999 });
    assert.deepEqual(parseRange("bytes=-5000", size), { kind: "part", start: 0, end: 999 });
    assert.deepEqual(parseRange("bytes=990-5000", size), { kind: "part", start: 990, end: 999 });
  });
  it("malformed or out of reach: 416", () => {
    for (const h of ["bytes=1000-", "bytes=500-400", "bytes=abc", "bytes=-", "bytes=-0", "bytes=1e3-"]) assert.deepEqual(parseRange(h, size), { kind: "unsatisfiable" }, h);
    assert.deepEqual(parseRange("bytes=0-", 0), { kind: "unsatisfiable" });
  });
  it("none, another unit or several ranges: the whole file", () => {
    assert.deepEqual(parseRange(null, size), { kind: "full" });
    assert.deepEqual(parseRange("items=0-1", size), { kind: "full" });
    assert.deepEqual(parseRange("bytes=0-1,5-6", size), { kind: "full" });
  });
});

describe("evictionPlan: room in the store", () => {
  const now = new Date("2026-12-18T12:00:00Z");
  const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
  const cap = 1000;
  it("nothing while it fits", () => {
    assert.deepEqual(evictionPlan(500, 400, [{ id: "a", size: 100, messageAt: daysAgo(200) }], now, cap), { ok: true, evict: [] });
  });
  it("the oldest past 90 days first, only as many as it takes", () => {
    const list = [
      { id: "young", size: 400, messageAt: daysAgo(10) },
      { id: "old2", size: 100, messageAt: daysAgo(100) },
      { id: "old1", size: 100, messageAt: daysAgo(300) },
      { id: "old3", size: 100, messageAt: daysAgo(95) },
    ];
    assert.deepEqual(evictionPlan(950, 200, list, now, cap), { ok: true, evict: ["old1", "old2"] });
  });
  it("never one younger than 90 days: refused instead, saying why", () => {
    const r = evictionPlan(950, 200, [{ id: "young", size: 900, messageAt: daysAgo(89) }], now, cap);
    assert.ok(!r.ok);
    assert.match(r.why, /older than 90 days/);
  });
});
