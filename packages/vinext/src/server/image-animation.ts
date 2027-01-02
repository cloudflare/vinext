/**
 * Animated image detection for the image optimization endpoint.
 *
 * Next.js serves an animated GIF, PNG (APNG) or WebP unoptimized rather than
 * flattening it to its first frame, and gives an animated static import no
 * blur placeholder. This is a port of the `is-animated` package Next.js canary
 * compiles in (packages/next/src/compiled/is-animated, MIT, Jakub Freisler),
 * which `imageOptimizerTransform` (server/image-optimizer/transform.ts) and
 * `getBlurImage` (next-image-loader/blur.ts) call on the image's bytes. Its
 * PNG check returns at the first `fdAT` frame; this one reads on to the end,
 * which answers the same for a well-formed APNG and lets the endpoint learn
 * the source's length.
 */

import type { ImageSourceReader } from "./image-source-reader.js";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const WEBP_FOURCC = [0x57, 0x45, 0x42, 0x50]; // "WEBP"
const WEBP_VP8X_CHUNK = [0x56, 0x50, 0x38, 0x58]; // "VP8X"
const FTYP_BOX = [0x66, 0x74, 0x79, 0x70]; // "ftyp"

function bytesAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return expected.every((byte, index) => bytes[offset + index] === byte);
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** Length of a run of GIF data sub-blocks, including its zero terminator. */
async function gifDataBlocksLength(source: ImageSourceReader, offset: number): Promise<number> {
  let length = 0;
  for (;;) {
    const size = (await source.byte(offset + length)) ?? 0;
    if (size === 0) return length + 1;
    length += size + 1;
  }
}

async function isAnimatedGif(source: ImageSourceReader, head: Uint8Array): Promise<boolean> {
  let hasColorTable = head[10] & 0x80;
  let colorTableSize = head[10] & 0x07;
  // Header and logical screen descriptor, then the global color table.
  let offset = 13 + (hasColorTable ? 3 * 2 ** (colorTableSize + 1) : 0);
  let frames = 0;
  while (frames < 2) {
    switch ((await source.byte(offset)) ?? 0x3b) {
      // Image descriptor, its local color table, then its image data.
      case 0x2c: {
        frames += 1;
        const flags = (await source.byte(offset + 9)) ?? 0;
        hasColorTable = flags & 0x80;
        colorTableSize = flags & 0x07;
        offset += 10 + (hasColorTable ? 3 * 2 ** (colorTableSize + 1) : 0);
        offset += (await gifDataBlocksLength(source, offset + 1)) + 1;
        break;
      }
      // Extension block.
      case 0x21:
        offset += 2;
        offset += await gifDataBlocksLength(source, offset);
        break;
      // Trailer, which the source's end reads as, or anything unexpected.
      default:
        return false;
    }
  }
  return true;
}

/** An APNG has an `acTL` chunk before its first `IDAT`, and `fdAT` frames after. */
async function isAnimatedPng(source: ImageSourceReader): Promise<boolean> {
  let hasAnimationControl = false;
  let hasImageData = false;
  let hasFrameData = false;
  let previousChunk: string | null = null;
  let offset = 8;
  for (;;) {
    // Chunk length and type must fit; a truncated chunk ends the scan.
    const header = await source.bytes(offset, 8);
    if (header.byteLength < 8) break;
    const length = new DataView(header.buffer).getUint32(0);
    const chunk = ascii(header, 4, 8);
    switch (chunk) {
      case "acTL":
        hasAnimationControl = true;
        break;
      case "IDAT":
        if (!hasAnimationControl) return false;
        if (previousChunk !== "fcTL" && previousChunk !== "IDAT") return false;
        hasImageData = true;
        break;
      case "fdAT":
        if (!hasImageData) return false;
        if (previousChunk !== "fcTL" && previousChunk !== "fdAT") return false;
        hasFrameData = true;
        break;
    }
    previousChunk = chunk;
    offset += 12 + length;
  }
  return hasAnimationControl && hasImageData && hasFrameData;
}

/** A WebP is animated when its `VP8X` header sets the animation flag. */
async function isAnimatedWebp(source: ImageSourceReader): Promise<boolean> {
  const bytes = await source.bytes(0, 30);
  return bytes.length >= 30 && bytesAt(bytes, 12, WEBP_VP8X_CHUNK) && (bytes[20] & 0x02) !== 0;
}

/** The major and compatible brands of the `ftyp` box an ISOBMFF file starts with. */
async function ftypBrands(source: ImageSourceReader, head: Uint8Array): Promise<string[]> {
  const size = new DataView(head.buffer, head.byteOffset).getUint32(0);
  const brands = [ascii(head, 8, 12)];
  const box = await source.bytes(0, size);
  for (let offset = 16; offset + 4 <= size && offset + 4 <= box.length; offset += 4) {
    brands.push(ascii(box, offset, offset + 4));
  }
  return brands;
}

/**
 * Whether a source is an animated GIF, PNG, WebP or AVIF, judged by its
 * signature. An AVIF is animated when its `ftyp` brands include `avis`.
 * The source is parsed as it streams in, so only the bytes a format's check
 * needs are read, and none are kept beyond what the reader holds to replay.
 */
export async function isAnimatedImage(source: ImageSourceReader): Promise<boolean> {
  const head = await source.bytes(0, 12);
  if (ascii(head, 0, 3) === "GIF") return isAnimatedGif(source, head);
  if (bytesAt(head, 0, PNG_SIGNATURE)) return isAnimatedPng(source);
  if (bytesAt(head, 8, WEBP_FOURCC)) return isAnimatedWebp(source);
  if (head.length >= 12 && bytesAt(head, 4, FTYP_BOX)) {
    const brands = await ftypBrands(source, head);
    if (brands.includes("avif") || brands.includes("avis")) return brands.includes("avis");
  }
  return false;
}
