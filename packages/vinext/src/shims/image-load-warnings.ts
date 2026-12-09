/**
 * Dev-only next/image warnings Next.js logs once an image has loaded
 * (`handleLoading` in packages/next/src/client/image-component.tsx, v16.4.6).
 * Kept out of the next/image module so they add no export to it.
 */

const warnedMessages = new Set<string>();

function warnOnce(message: string): void {
  if (warnedMessages.has(message)) return;
  warnedMessages.add(message);
  console.warn(message);
}

/**
 * Dev-only check that a loaded `fill` image without a narrower `sizes` is
 * actually rendered close to the viewport width.
 * Ported from Next.js `handleLoading` in packages/next/src/client/image-component.tsx.
 */
function warnFillImageSizes(img: HTMLImageElement, sizesInput: string | undefined): void {
  if (sizesInput && sizesInput !== "100vw") return;
  const widthViewportRatio = img.getBoundingClientRect().width / window.innerWidth;
  if (widthViewportRatio >= 0.6) return;
  const src = img.src;
  const origSrc = new URL(src, "http://n").searchParams.get("url") || src;
  if (sizesInput === "100vw") {
    warnOnce(
      `Image with src "${origSrc}" has "fill" prop and "sizes" prop of "100vw", but image is not rendered at full viewport width. Please adjust "sizes" to improve page performance. Read more: https://nextjs.org/docs/api-reference/next/image#sizes`,
    );
  } else {
    warnOnce(
      `Image with src "${origSrc}" has "fill" but is missing "sizes" prop. Please add it to improve page performance. Read more: https://nextjs.org/docs/api-reference/next/image#sizes`,
    );
  }
}

/**
 * Dev-only checks Next.js runs once an image has loaded (`handleLoading` in
 * packages/next/src/client/image-component.tsx, v16.4.6): a `fill` image needs
 * a positioned parent and a height, and CSS that changes only one of an
 * image's width and height distorts its aspect ratio.
 */
export function warnLoadedImageSize(
  img: HTMLImageElement,
  fill: boolean,
  checkFillSizes: boolean,
  sizesInput: string | undefined,
): void {
  const src = img.src;
  const origSrc = new URL(src, "http://n").searchParams.get("url") || src;
  if (fill) {
    if (checkFillSizes) warnFillImageSizes(img, sizesInput);
    if (img.parentElement) {
      const { position } = window.getComputedStyle(img.parentElement);
      const valid = ["absolute", "fixed", "relative"];
      if (!valid.includes(position)) {
        warnOnce(
          `Image with src "${origSrc}" has "fill" and parent element with invalid "position". Provided "${position}" should be one of ${valid
            .map(String)
            .join(",")}.`,
        );
      }
    }
    if (img.height === 0) {
      warnOnce(
        `Image with src "${origSrc}" has "fill" and a height value of 0. This is likely because the parent element of the image has not been styled to have a set height.`,
      );
    }
  }
  const heightModified = img.height.toString() !== img.getAttribute("height");
  const widthModified = img.width.toString() !== img.getAttribute("width");
  if (heightModified !== widthModified) {
    warnOnce(
      `Image with src "${origSrc}" has either width or height modified, but not the other. If you use CSS to change the size of your image, also include the styles 'width: "auto"' or 'height: "auto"' to maintain the aspect ratio.`,
    );
  }
}
