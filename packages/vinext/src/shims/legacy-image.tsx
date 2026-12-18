/**
 * next/legacy/image shim
 *
 * Provides the pre-Next.js 13 Image component API with layout prop.
 * Translates legacy props (layout, objectFit, objectPosition) to the
 * modern Image component's fill/style props.
 *
 * This module is used by apps that ran the `next-image-to-legacy-image`
 * codemod when upgrading from Next.js 12.
 */
import React from "react";
import Image from "./image.js";
import type { ImagePropsWithLegacyAttributes, LegacyImageAttributes } from "./image.js";
import {
  __dangerouslyAllowSVG,
  __globallyUnoptimized,
  __isDev,
  ALL_IMAGE_WIDTHS,
  RESPONSIVE_WIDTHS,
  getImageStyle,
  imageOptimizationUrl,
  isDataOrBlobUrl,
  isRemoteUrl,
  isSvgUrl,
  resolveImageSource,
  validateRemoteUrl,
} from "./image-props.js";
import { getDeploymentId } from "../utils/deployment-id.js";
import type {
  ImageLoader,
  ImageLoaderProps,
  ImageProps,
} from "@vinext/types/next/upstream/dist/client/legacy/image";

export type { ImageLoader, ImageLoaderProps, ImageProps };

type LegacyLayout = "fill" | "fixed" | "intrinsic" | "responsive";

// The modern Image takes the legacy attributes as an internal prop that its
// public type leaves out.
const ImageWithLegacyAttributes = Image as React.ForwardRefExoticComponent<
  ImagePropsWithLegacyAttributes & React.RefAttributes<HTMLImageElement>
>;

function getInt(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string") return parseInt(value, 10);
  return undefined;
}

/** Ported from `getWidths` in Next.js packages/next/src/client/legacy/image.tsx. */
function getLegacyWidths(
  width: number | undefined,
  layout: LegacyLayout,
  sizes: string | undefined,
): { widths: number[]; kind: "w" | "x" } {
  if (sizes && (layout === "fill" || layout === "responsive")) {
    // Find all the "vw" percent sizes used in the sizes prop
    const viewportWidthRe = /(^|\s)(1?\d?\d)vw/g;
    const percentSizes = Array.from(sizes.matchAll(viewportWidthRe), (match) =>
      parseInt(match[2], 10),
    );
    if (percentSizes.length) {
      const smallestRatio = Math.min(...percentSizes) * 0.01;
      return {
        widths: ALL_IMAGE_WIDTHS.filter((size) => size >= RESPONSIVE_WIDTHS[0] * smallestRatio),
        kind: "w",
      };
    }
    return { widths: ALL_IMAGE_WIDTHS, kind: "w" };
  }
  if (typeof width !== "number" || layout === "fill" || layout === "responsive") {
    return { widths: RESPONSIVE_WIDTHS, kind: "w" };
  }
  const widths = [
    ...new Set(
      [width, width * 2].map(
        (target) =>
          ALL_IMAGE_WIDTHS.find((size) => size >= target) ??
          ALL_IMAGE_WIDTHS[ALL_IMAGE_WIDTHS.length - 1],
      ),
    ),
  ];
  return { widths, kind: "x" };
}

/**
 * Add the deployment ID to an unoptimized local source that lacks one, as
 * `generateImgAttrs` does in Next.js packages/next/src/client/legacy/image.tsx.
 */
function withDeploymentId(src: string): string {
  if (!src.startsWith("/") || src.startsWith("//")) return src;
  const deploymentId = getDeploymentId();
  if (!deploymentId) return src;
  const queryIndex = src.indexOf("?");
  if (queryIndex === -1) return `${src}?dpl=${deploymentId}`;
  const params = new URLSearchParams(src.slice(queryIndex + 1));
  if (params.get("dpl")) return src;
  params.append("dpl", deploymentId);
  return `${src.slice(0, queryIndex)}?${params.toString()}`;
}

/**
 * The image's src, srcSet and sizes, for the main `<img>` and its
 * `<noscript>` fallback alike. Ported from
 * `generateImgAttrs` in Next.js packages/next/src/client/legacy/image.tsx.
 *
 * Unlike Next.js, a remote source without a custom loader is used as-is:
 * vinext's `/_next/image` endpoint serves local sources only.
 */
function generateLegacyImgAttrs(input: {
  src: string;
  unoptimized: boolean;
  layout: LegacyLayout;
  width: number | undefined;
  quality: number | undefined;
  sizes: string | undefined;
  loader: ImageLoader | undefined;
}): LegacyImageAttributes {
  const { src, layout, width, quality, sizes, loader } = input;
  if (input.unoptimized || (!loader && isRemoteUrl(src))) {
    return { src: withDeploymentId(src), srcSet: undefined, sizes: undefined };
  }

  const load = (w: number): string => {
    if (loader) return loader({ src, width: w, quality });
    // The default loader serves SVGs as-is unless dangerouslyAllowSVG is set.
    if (!__dangerouslyAllowSVG && isSvgUrl(src)) return src;
    return imageOptimizationUrl(src, w, quality);
  };

  const { widths, kind } = getLegacyWidths(width, layout, sizes);
  return {
    sizes: !sizes && kind === "w" ? "100vw" : sizes,
    srcSet: widths.map((w, i) => `${load(w)} ${kind === "w" ? w : i + 1}${kind}`).join(", "),
    src: load(widths[widths.length - 1]),
  };
}

function LegacyImage(props: ImageProps): React.ReactElement {
  const {
    layout: layoutProp,
    objectFit,
    objectPosition,
    onLoadingComplete,
    onLoad,
    alt,
    width,
    height,
    style,
    lazyRoot: _lazyRoot,
    lazyBoundary: _lazyBoundary,
    ...rest
  } = props;
  const { src: srcProp, sizes, unoptimized: unoptimizedProp, priority, loading, loader } = props;

  // Like Next.js, a missing or empty layout defaults to responsive when
  // `sizes` is set and intrinsic otherwise.
  const layout: LegacyLayout = layoutProp || (rest.sizes ? "responsive" : "intrinsic");

  // Translate legacy props to modern Image props
  const modernStyle: React.CSSProperties = { ...style };

  if (objectFit) modernStyle.objectFit = objectFit;
  if (objectPosition) modernStyle.objectPosition = objectPosition;

  const handleLoad = onLoadingComplete
    ? (e: React.SyntheticEvent<HTMLImageElement>) => {
        const img = e.currentTarget;
        onLoadingComplete({
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
        });
        onLoad?.(e);
      }
    : onLoad;

  if (layout === "responsive") {
    // Responsive: takes full width, maintains aspect ratio
    modernStyle.width = "100%";
    modernStyle.height = "auto";
  } else if (layout === "intrinsic") {
    modernStyle.maxWidth = "100%";
    modernStyle.height = "auto";
  }

  // For "fixed" and "intrinsic", pass width/height directly
  const w = typeof width === "string" ? parseInt(width, 10) : width;
  const h = typeof height === "string" ? parseInt(height, 10) : height;

  const source = resolveImageSource({ src: srcProp, width: w, height: h });
  const src = source.src;
  let isLazy = !priority && (loading === "lazy" || loading === undefined);
  let unoptimized = unoptimizedProp === true || __globallyUnoptimized;
  if (isDataOrBlobUrl(src)) {
    unoptimized = true;
    isLazy = false;
  }
  const attributes = generateLegacyImgAttrs({
    src,
    unoptimized,
    layout,
    // getWidths() ignores the width of a fill image.
    width: source.width,
    quality: getInt(props.quality),
    sizes,
    loader,
  });
  // The main image picks its widths with the legacy rules too. Unoptimized
  // images and remote ones without a loader keep the modern Image's handling
  // (as-is, or remote pattern validation and CDN transforms).
  const legacyAttributes = unoptimized || (!loader && isRemoteUrl(src)) ? undefined : attributes;

  const image =
    layout === "fill" ? (
      <ImageWithLegacyAttributes
        alt={alt ?? ""}
        fill
        style={modernStyle}
        onLoad={handleLoad}
        {...rest}
        legacyAttributes={legacyAttributes}
      />
    ) : (
      <ImageWithLegacyAttributes
        alt={alt ?? ""}
        width={w}
        height={h}
        style={modernStyle}
        onLoad={handleLoad}
        {...rest}
        legacyAttributes={legacyAttributes}
      />
    );

  const noscript =
    isLazy || props.placeholder === "blur"
      ? renderNoscriptFallback(props, layout, modernStyle, source, unoptimized, isLazy, attributes)
      : null;
  return noscript ? (
    <>
      {image}
      {noscript}
    </>
  ) : (
    image
  );
}

/**
 * Next.js renders a `<noscript><img></noscript>` fallback beside a lazy or
 * blurred legacy image, so clients without JavaScript still get the image
 * (`ImageElement` in packages/next/src/client/legacy/image.tsx). The modern
 * `next/image` has no such fallback, so the legacy shim renders it itself.
 *
 * The fallback keeps the main image's attributes and style (without the blur
 * placeholder), with the src, srcSet and sizes Next.js generates for it.
 */
function renderNoscriptFallback(
  props: ImageProps,
  layout: LegacyLayout,
  modernStyle: React.CSSProperties,
  source: ReturnType<typeof resolveImageSource>,
  unoptimized: boolean,
  isLazy: boolean,
  attributes: LegacyImageAttributes,
): React.ReactElement | null {
  const {
    loading,
    loader,
    alt,
    className,
    // Consumed here or by the main image; never spread on the fallback.
    src: _src,
    sizes: _sizes,
    unoptimized: _unoptimized,
    priority: _priority,
    quality: _quality,
    placeholder: _placeholder,
    layout: _layout,
    objectFit: _objectFit,
    objectPosition: _objectPosition,
    onLoadingComplete: _onLoadingComplete,
    onLoad: _onLoad,
    onError: _onError,
    width: _width,
    height: _height,
    style: _style,
    lazyRoot: _lazyRoot,
    lazyBoundary: _lazyBoundary,
    blurDataURL: _blurDataURL,
    ...rest
  } = props;

  const src = source.src;

  // The main image renders nothing for a remote source that the image config
  // blocks in production, so neither does its fallback.
  if (!__isDev && !unoptimized && !loader && isRemoteUrl(src) && !validateRemoteUrl(src).allowed) {
    return null;
  }

  const fill = layout === "fill";

  return (
    <noscript>
      <img
        {...rest}
        alt={alt ?? ""}
        // Keep `loading` before `src`: React sets attributes in order, and
        // Safari and Firefox would otherwise not lazy load
        // (https://github.com/facebook/react/issues/25883).
        loading={isLazy ? "lazy" : loading}
        decoding="async"
        data-nimg={fill ? "fill" : "1"}
        width={fill ? undefined : source.width}
        height={fill ? undefined : source.height}
        // Without JavaScript the alt text never needs revealing on error, so
        // the fallback is not given `color: transparent`.
        style={getImageStyle(fill, modernStyle, undefined, undefined, true)}
        className={className}
        sizes={attributes.sizes}
        srcSet={attributes.srcSet}
        src={attributes.src}
      />
    </noscript>
  );
}

export default LegacyImage;
