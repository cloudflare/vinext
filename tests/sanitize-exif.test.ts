// Ported from Next.js: test/unit/sanitize-exif.test.ts
// https://github.com/vercel/next.js/blob/canary/test/unit/sanitize-exif.test.ts
// The cases cover the JPEG, PNG and WebP walkers that static image imports go
// through before sharp makes their blur image.
import { describe, it, expect } from "vite-plus/test";
import * as zlib from "node:zlib";
import { sanitizeExif } from "../packages/vinext/src/image/sanitize-exif.js";

function crc32(buffer: Buffer): number {
  if (zlib.crc32) return zlib.crc32(buffer);
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const EXIF_IFD_POINTER = 0x8769;
const GPS_IFD_POINTER = 0x8825;
const ORIENTATION = 0x0112;
const TYPE_LONG = 4;
const TYPE_SHORT = 3;

function entry(buf: Buffer, at: number, tag: number, type: number, value: number) {
  buf.writeUInt16LE(tag, at);
  buf.writeUInt16LE(type, at + 2);
  buf.writeUInt32LE(1, at + 4);
  if (type === TYPE_SHORT) {
    buf.writeUInt16LE(value, at + 8);
  } else {
    buf.writeUInt32LE(value, at + 8);
  }
}

/** A little-endian TIFF whose EXIF and GPS IFDs point at each other `fanOut` times. */
function buildCycleTiff(fanOut: number, orientation?: number): Buffer {
  const ifd0Entries = (orientation ? 1 : 0) + 1;
  const ifd0 = Buffer.alloc(2 + ifd0Entries * 12 + 4);
  ifd0.writeUInt16LE(ifd0Entries, 0);
  let slot = 2;
  if (orientation) {
    entry(ifd0, slot, ORIENTATION, TYPE_SHORT, orientation);
    slot += 12;
  }
  const IFD0_OFF = 8;
  const EXIF_OFF = IFD0_OFF + ifd0.length;
  const exifIfd = Buffer.alloc(2 + fanOut * 12 + 4);
  exifIfd.writeUInt16LE(fanOut, 0);
  const GPS_OFF = EXIF_OFF + exifIfd.length;
  const gpsIfd = Buffer.alloc(2 + fanOut * 12 + 4);
  gpsIfd.writeUInt16LE(fanOut, 0);
  for (let i = 0; i < fanOut; i++) {
    entry(exifIfd, 2 + i * 12, GPS_IFD_POINTER, TYPE_LONG, GPS_OFF);
    entry(gpsIfd, 2 + i * 12, EXIF_IFD_POINTER, TYPE_LONG, EXIF_OFF);
  }
  entry(ifd0, slot, EXIF_IFD_POINTER, TYPE_LONG, EXIF_OFF);

  const header = Buffer.alloc(8);
  header.write("II", 0, "ascii");
  header.writeUInt16LE(0x2a, 2);
  header.writeUInt32LE(IFD0_OFF, 4);
  return Buffer.concat([header, ifd0, exifIfd, gpsIfd]);
}

function app1(tiff: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const seg = Buffer.alloc(4 + payload.length);
  seg.writeUInt16BE(0xffe1, 0);
  seg.writeUInt16BE(payload.length + 2, 2);
  payload.copy(seg, 4);
  return seg;
}

function readIfd0(tiff: Buffer) {
  const ifd0 = tiff.readUInt32LE(4);
  const count = tiff.readUInt16LE(ifd0);
  const tags = new Map<number, number>();
  for (let i = 0; i < count; i++) {
    const e = ifd0 + 2 + i * 12;
    tags.set(tiff.readUInt16LE(e), tiff.readUInt16LE(e + 8));
  }
  return tags;
}

function extractApp1Tiff(jpeg: Buffer): Buffer {
  let i = 2;
  while (i + 4 <= jpeg.length) {
    if (jpeg[i] !== 0xff) break;
    const marker = jpeg[i + 1];
    if (marker === 0xda) break;
    const len = jpeg.readUInt16BE(i + 2);
    if (marker === 0xe1 && jpeg.toString("latin1", i + 4, i + 10) === "Exif\0\0") {
      return jpeg.subarray(i + 10, i + 2 + len);
    }
    i += 2 + len;
  }
  throw new Error("no APP1 EXIF found");
}

const MINIMAL_JPEG_PREFIX = Buffer.from([0xff, 0xd8]);
const MINIMAL_JPEG_SUFFIX = Buffer.from([0xff, 0xd9]);
function jpegWith(tiff: Buffer): Buffer {
  return Buffer.concat([MINIMAL_JPEG_PREFIX, app1(tiff), MINIMAL_JPEG_SUFFIX]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0);
  return Buffer.concat([len, t, data, crc]);
}
function pngWith(tiff: Buffer): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", Buffer.alloc(13)),
    pngChunk("eXIf", tiff),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function riffChunk(fourCC: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(fourCC, 0, "latin1");
  head.writeUInt32LE(data.length, 4);
  const pad = data.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([head, data, pad]);
}
function webpWith(tiff: Buffer): Buffer {
  // Minimal RIFF/WEBP with a VP8X chunk and an EXIF chunk. Not a decodable
  // image, but structurally valid for the chunk walker.
  const body = Buffer.concat([
    Buffer.from("WEBP", "latin1"),
    riffChunk("VP8X", Buffer.alloc(10)),
    riffChunk("EXIF", tiff),
  ]);
  const out = Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.alloc(4), body]);
  out.writeUInt32LE(body.length, 4);
  return out;
}

describe("sanitizeExif", () => {
  it("strips EXIF/GPS sub-IFD pointers from a JPEG while keeping orientation", async () => {
    const jpeg = jpegWith(buildCycleTiff(100, 6));
    const original = Buffer.from(jpeg);
    await sanitizeExif(jpeg);

    expect(jpeg.length).toBe(original.length);
    const tags = readIfd0(extractApp1Tiff(jpeg));
    expect(tags.has(EXIF_IFD_POINTER)).toBe(false);
    expect(tags.has(GPS_IFD_POINTER)).toBe(false);
    expect(tags.get(ORIENTATION)).toBe(6);
  });

  it("strips pointers from a PNG eXIf chunk and fixes its CRC", async () => {
    const png = pngWith(buildCycleTiff(100, 3));
    await sanitizeExif(png);

    let i = 8;
    let checked = false;
    while (i + 12 <= png.length) {
      const len = png.readUInt32BE(i);
      const type = png.toString("latin1", i + 4, i + 8);
      if (type === "eXIf") {
        const tags = readIfd0(png.subarray(i + 8, i + 8 + len));
        expect(tags.has(EXIF_IFD_POINTER)).toBe(false);
        expect(tags.get(ORIENTATION)).toBe(3);
        expect(png.readUInt32BE(i + 8 + len)).toBe(crc32(png.subarray(i + 4, i + 8 + len)) >>> 0);
        checked = true;
      }
      if (type === "IEND") break;
      i += 12 + len;
    }
    expect(checked).toBe(true);
  });

  it("strips pointers from a WebP EXIF chunk without changing RIFF size", async () => {
    const webp = webpWith(buildCycleTiff(100, 8));
    const riffSizeBefore = webp.readUInt32LE(4);
    await sanitizeExif(webp);
    expect(webp.readUInt32LE(4)).toBe(riffSizeBefore);

    let i = 12;
    let checked = false;
    while (i + 8 <= webp.length) {
      const size = webp.readUInt32LE(i + 4);
      if (webp.toString("latin1", i, i + 4) === "EXIF") {
        const tags = readIfd0(webp.subarray(i + 8, i + 8 + size));
        expect(tags.has(EXIF_IFD_POINTER)).toBe(false);
        expect(tags.has(GPS_IFD_POINTER)).toBe(false);
        expect(tags.get(ORIENTATION)).toBe(8);
        checked = true;
      }
      i += 8 + size + (size & 1);
    }
    expect(checked).toBe(true);
  });

  it("is a no-op on non-image and malformed input, never throwing", async () => {
    for (const buf of [
      Buffer.alloc(0),
      Buffer.from([0xff]),
      Buffer.from("not an image at all"),
      Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00]), // JPEG, truncated APP1
      Buffer.concat([MINIMAL_JPEG_PREFIX, MINIMAL_JPEG_SUFFIX]), // JPEG, no EXIF
    ]) {
      const copy = Buffer.from(buf);
      await expect(sanitizeExif(buf)).resolves.toBeUndefined();
      expect(buf).toEqual(copy);
    }
  });

  it("is idempotent", async () => {
    const once = jpegWith(buildCycleTiff(100, 6));
    await sanitizeExif(once);
    const twice = Buffer.from(once);
    await sanitizeExif(twice);
    expect(twice).toEqual(once);
  });
});
