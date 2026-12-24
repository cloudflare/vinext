/**
 * Blur placeholders for statically imported images (`import img from "./a.jpg"`).
 *
 * A port of Next.js's `getBlurImage`
 * (packages/next/src/build/webpack/loaders/next-image-loader/blur.ts) and the
 * part of `optimizeImage` (packages/next/src/server/image-optimizer/sharp.ts)
 * it calls. A non-animated JPEG, PNG, WebP or AVIF gets a blur image shrunk to
 * 8px on its longest side at quality 70. A build inlines it as a data URL, and
 * dev points at the `/_next/image` endpoint instead, so dev startup pays nothing.
 *
 * vinext has no image encoder of its own. Builds use `sharp` when the app has
 * it installed (Next.js apps get it through `next`), and leave the data URL
 * out otherwise.
 */

import { createRequire } from "node:module";
import path from "pathslash";
import { pathToFileURL } from "node:url";
import { isAnimatedImage } from "../server/image-animation.js";
import { ImageSourceReader } from "../server/image-source-reader.js";
import { sanitizeExif } from "./sanitize-exif.js";

const BLUR_IMG_SIZE = 8;
export const BLUR_QUALITY = 70;
// Should match the formats Next.js lists in VALID_BLUR_EXT.
const VALID_BLUR_EXT = ["jpeg", "png", "webp", "avif"];
// DEFAULT_IMG_OPT_TIMEOUT_IN_SECONDS in shared/lib/image-optimizer-constants.ts.
const BLUR_TIMEOUT_IN_SECONDS = 7;

/** The part of sharp's API the blur image needs. */
type SharpPipeline = {
  timeout(options: { seconds: number }): SharpPipeline;
  rotate(): SharpPipeline;
  resize(width: number, height: number): SharpPipeline;
  avif(options: { quality: number; effort: number }): SharpPipeline;
  webp(options: { quality: number }): SharpPipeline;
  png(options: { quality: number }): SharpPipeline;
  jpeg(options: { quality: number; mozjpeg: boolean }): SharpPipeline;
  toBuffer(): Promise<Buffer>;
};
export type Sharp = (input: Buffer) => SharpPipeline;
type SharpModule = Sharp & {
  block(options: { operation: string[] }): void;
  unblock(options: { operation: string[] }): void;
};

/**
 * Load `sharp` as the app at `root` resolves it, or null when it isn't
 * installed or can't load on this platform.
 *
 * Like Next.js's getSharp (server/image-optimizer/sharp.ts), every libvips
 * loader is blocked except those for the formats Next.js decodes, so a file
 * whose bytes aren't one of them (a TIFF named `.jpg`) never reaches another
 * decoder.
 */
export async function loadAppSharp(root: string): Promise<Sharp | null> {
  let sharp: SharpModule;
  try {
    const resolved = createRequire(path.join(root, "package.json")).resolve("sharp");
    const mod = (await import(pathToFileURL(resolved).href)) as { default?: SharpModule };
    sharp = mod.default ?? (mod as unknown as SharpModule);
  } catch {
    return null;
  }
  sharp.block({ operation: ["VipsForeignLoad"] });
  sharp.unblock({
    operation: [
      "VipsForeignLoadHeif", // avif
      "VipsForeignLoadJpeg",
      "VipsForeignLoadNsgif",
      "VipsForeignLoadPng",
      "VipsForeignLoadSvg",
      "VipsForeignLoadWebp",
    ],
  });
  return sharp;
}

/**
 * The extension Next.js's image loader reads from the file name: `[ext]` as
 * written, with `jpg` read as `jpeg`.
 */
export function blurImageExtension(imagePath: string): string {
  const extension = path.extname(imagePath).slice(1);
  return extension === "jpg" ? "jpeg" : extension;
}

export type BlurImage = {
  /** The inline data URL. Never set in dev, where the caller builds the endpoint URL. */
  dataURL?: string;
  width: number;
  height: number;
  /** Set when a build should have made a data URL but `sharp` isn't installed. */
  missingSharp?: boolean;
};

async function isAnimated(content: Buffer): Promise<boolean> {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(content);
      controller.close();
    },
  });
  return isAnimatedImage(new ImageSourceReader(stream, Infinity));
}

/**
 * Port of Next.js's `getBlurImage`. `width` and `height` stay 0, and
 * `dataURL` unset, for formats it doesn't blur and for animated images.
 */
export async function getBlurImage(
  content: Buffer,
  extension: string,
  imageSize: { width: number; height: number },
  options: { isDev: boolean; loadSharp: () => Promise<Sharp | null> },
): Promise<BlurImage> {
  if (!VALID_BLUR_EXT.includes(extension) || !imageSize.width || !imageSize.height) {
    return { width: 0, height: 0 };
  }
  if (await isAnimated(content)) return { width: 0, height: 0 };

  // Shrink the image's largest dimension.
  let width: number;
  let height: number;
  if (imageSize.width >= imageSize.height) {
    width = BLUR_IMG_SIZE;
    height = Math.max(Math.round((imageSize.height / imageSize.width) * BLUR_IMG_SIZE), 1);
  } else {
    width = Math.max(Math.round((imageSize.width / imageSize.height) * BLUR_IMG_SIZE), 1);
    height = BLUR_IMG_SIZE;
  }

  if (options.isDev) return { width, height };

  const sharp = await options.loadSharp();
  if (!sharp) return { width, height, missingSharp: true };

  // Like Next.js's optimizeImage: sanitizeExif() mutates its buffer, so it
  // runs on a copy, and drops EXIF sub-IFD cycles that could stall libexif
  // before sharp's timeout starts.
  const sanitized = Buffer.from(content);
  await sanitizeExif(sanitized);
  const transformer = sharp(sanitized)
    .timeout({ seconds: BLUR_TIMEOUT_IN_SECONDS })
    .rotate()
    .resize(width, height);
  if (extension === "avif") {
    transformer.avif({ quality: Math.max(Math.round(BLUR_QUALITY * (50 / 80)), 1), effort: 3 });
  } else if (extension === "webp") {
    transformer.webp({ quality: BLUR_QUALITY });
  } else if (extension === "png") {
    transformer.png({ quality: BLUR_QUALITY });
  } else {
    transformer.jpeg({ quality: BLUR_QUALITY, mozjpeg: true });
  }
  const resized = await transformer.toBuffer();
  return { dataURL: `data:image/${extension};base64,${resized.toString("base64")}`, width, height };
}
