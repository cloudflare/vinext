/**
 * next/legacy/image shim
 *
 * Provides the pre-Next.js 13 Image component API with layout prop.
 * Renders Next.js's legacy wrapper <span>s and image style for the layout,
 * and the image itself through the modern Image component.
 *
 * This module is used by apps that ran the `next-image-to-legacy-image`
 * codemod when upgrading from Next.js 12.
 */
import React from "react";
import ImageComponent, {
  type InternalImageProps,
  type LegacyImageAttributes,
  type LegacyImageLayout,
} from "./image.js";
import {
  __dangerouslyAllowSVG,
  __globallyUnoptimized,
  __isDev,
  ALL_IMAGE_WIDTHS,
  RESPONSIVE_WIDTHS,
  imageOptimizationUrl,
  isDataOrBlobUrl,
  isRemoteUrl,
  isSvgUrl,
  resolveImageSource,
  validateRemoteUrl,
  withDeploymentId,
} from "./image-props.js";
import type {
  ImageLoader,
  ImageLoaderProps,
  ImageProps,
} from "@vinext/types/next/upstream/dist/client/legacy/image";

// The modern component, with the internal props this shim sets: the one that
// renders its img as a legacy one, and the legacy SVG handling.
const Image = ImageComponent as React.ComponentType<InternalImageProps>;

export type { ImageLoader, ImageLoaderProps, ImageProps };

type LegacyLayout = LegacyImageLayout;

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

// The legacy image's wrapper, sizer and image styles. Ported from `Image` in
// Next.js packages/next/src/client/legacy/image.tsx.
const WRAPPER_STYLE: React.CSSProperties = {
  boxSizing: "border-box",
  display: "block",
  overflow: "hidden",
  width: "initial",
  height: "initial",
  background: "none",
  opacity: 1,
  border: 0,
  margin: 0,
  padding: 0,
};

const SIZER_STYLE: React.CSSProperties = {
  boxSizing: "border-box",
  display: "block",
  width: "initial",
  height: "initial",
  background: "none",
  opacity: 1,
  border: 0,
  margin: 0,
  padding: 0,
};

const SIZER_IMG_STYLE: React.CSSProperties = {
  display: "block",
  maxWidth: "100%",
  width: "initial",
  height: "initial",
  background: "none",
  opacity: 1,
  border: 0,
  margin: 0,
  padding: 0,
};

function getLayoutStyle(
  objectFit: ImageProps["objectFit"],
  objectPosition: ImageProps["objectPosition"],
): React.CSSProperties {
  return {
    position: "absolute",
    top: 0,
    left: 0,
    bottom: 0,
    right: 0,

    boxSizing: "border-box",
    padding: 0,
    border: "none",
    margin: "auto",

    display: "block",
    width: 0,
    height: 0,
    minWidth: "100%",
    maxWidth: "100%",
    minHeight: "100%",
    maxHeight: "100%",

    objectFit,
    objectPosition,
  };
}

type LegacyWrapper = {
  wrapperStyle: React.CSSProperties;
  sizerStyle: React.CSSProperties | undefined;
  sizerSvgUrl: string | undefined;
};

/**
 * The wrapper `<span>` style, and the sizer `<span>` and SVG the layout needs.
 * Ported from `Image` in Next.js packages/next/src/client/legacy/image.tsx.
 */
function getLegacyWrapper(
  layout: LegacyLayout,
  widthInt: number | undefined,
  heightInt: number | undefined,
): LegacyWrapper {
  const wrapperStyle: React.CSSProperties = { ...WRAPPER_STYLE };
  let sizerStyle: React.CSSProperties | undefined;
  let sizerSvgUrl: string | undefined;
  if (layout === "fill") {
    // <Image src="i.png" layout="fill" />
    wrapperStyle.display = "block";
    wrapperStyle.position = "absolute";
    wrapperStyle.top = 0;
    wrapperStyle.left = 0;
    wrapperStyle.bottom = 0;
    wrapperStyle.right = 0;
  } else if (typeof widthInt !== "undefined" && typeof heightInt !== "undefined") {
    // <Image src="i.png" width="100" height="100" />
    const quotient = heightInt / widthInt;
    const paddingTop = isNaN(quotient) ? "100%" : `${quotient * 100}%`;
    if (layout === "responsive") {
      wrapperStyle.display = "block";
      wrapperStyle.position = "relative";
      sizerStyle = { ...SIZER_STYLE, paddingTop };
    } else if (layout === "intrinsic") {
      wrapperStyle.display = "inline-block";
      wrapperStyle.position = "relative";
      wrapperStyle.maxWidth = "100%";
      sizerStyle = { ...SIZER_STYLE, maxWidth: "100%" };
      sizerSvgUrl = `data:image/svg+xml,%3csvg%20xmlns=%27http://www.w3.org/2000/svg%27%20version=%271.1%27%20width=%27${widthInt}%27%20height=%27${heightInt}%27/%3e`;
    } else if (layout === "fixed") {
      wrapperStyle.display = "inline-block";
      wrapperStyle.position = "relative";
      wrapperStyle.width = widthInt;
      wrapperStyle.height = heightInt;
    }
  }
  return { wrapperStyle, sizerStyle, sizerSvgUrl };
}

/**
 * Whether the modern Image renders nothing for this source: a remote image
 * the image config doesn't allow, in production. Unoptimized, inline and
 * custom-loader sources skip the check, as they do in the modern Image.
 */
function isBlockedRemoteImage(src: string, unoptimized: boolean, loader: unknown): boolean {
  return (
    !__isDev &&
    !unoptimized &&
    !isDataOrBlobUrl(src) &&
    !loader &&
    isRemoteUrl(src) &&
    !validateRemoteUrl(src).allowed
  );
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

  // Like Next.js, the layout style overrides the same keys of `style`, and
  // positions the image inside its wrapper <span>s.
  const imgStyle: React.CSSProperties = Object.assign(
    {},
    style,
    getLayoutStyle(objectFit, objectPosition),
  );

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

  const staticSource = resolveImageSource({ src: srcProp });
  // Like Next.js (`width = width || staticImageData.width` unless the layout
  // is fill, then `widthInt = getInt(width)`), a statically imported image
  // fills in a missing or zero size; otherwise an explicit 0 is kept. The
  // wrapper, the image's srcSet and the fallback all use this one size.
  const fillFromSource = layout !== "fill" && typeof props.src === "object";
  const w = getInt(fillFromSource ? width || staticSource.width : width);
  const h = getInt(fillFromSource ? height || staticSource.height : height);
  // The main image renders nothing for a blocked source, so neither do its
  // wrapper and fallback. An empty fragment, not null: `next/legacy/image`'s
  // type returns an element.
  if (
    isBlockedRemoteImage(
      staticSource.src,
      unoptimizedProp === true || __globallyUnoptimized,
      loader,
    )
  ) {
    return <></>;
  }
  const { wrapperStyle, sizerStyle, sizerSvgUrl } = getLegacyWrapper(layout, w, h);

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
      <Image
        alt={alt ?? ""}
        fill
        style={imgStyle}
        onLoad={handleLoad}
        {...rest}
        __legacyLayout={layout}
        legacySvg
        legacyAttributes={legacyAttributes}
      />
    ) : (
      <Image
        alt={alt ?? ""}
        width={w}
        height={h}
        style={imgStyle}
        onLoad={handleLoad}
        {...rest}
        __legacyLayout={layout}
        // A copy: the widths can be the shared configured size lists.
        __legacyWidths={
          layout === "responsive" ? [...getLegacyWidths(w, layout, rest.sizes).widths] : undefined
        }
        legacySvg
        legacyAttributes={legacyAttributes}
      />
    );

  return (
    <span style={wrapperStyle}>
      {sizerStyle ? (
        <span style={sizerStyle}>
          {sizerSvgUrl ? (
            <img style={SIZER_IMG_STYLE} alt="" aria-hidden={true} src={sizerSvgUrl} />
          ) : null}
        </span>
      ) : null}
      {image}
      {isLazy || props.placeholder === "blur"
        ? renderNoscriptFallback(props, layout, imgStyle, isLazy, attributes)
        : null}
    </span>
  );
}

/**
 * Next.js renders a `<noscript><img></noscript>` fallback beside a lazy or
 * blurred legacy image, so clients without JavaScript still get the image
 * (`ImageElement` in packages/next/src/client/legacy/image.tsx). The modern
 * `next/image` has no such fallback, so the legacy shim renders it itself.
 *
 * The fallback keeps the main image's attributes and `imgStyle` (without the
 * blur placeholder), with the src, srcSet and sizes Next.js generates for it.
 */
function renderNoscriptFallback(
  props: ImageProps,
  layout: LegacyLayout,
  imgStyle: React.CSSProperties,
  isLazy: boolean,
  attributes: LegacyImageAttributes,
): React.ReactElement | null {
  const {
    loading,
    alt,
    className,
    // Consumed here or by the main image; never spread on the fallback.
    loader: _loader,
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
        data-nimg={layout}
        style={imgStyle}
        className={className}
        sizes={attributes.sizes}
        srcSet={attributes.srcSet}
        src={attributes.src}
      />
    </noscript>
  );
}

// `next/legacy/image` is CommonJS in Next.js with `__esModule` set
// (packages/next/dist/client/legacy/image.js), so a CommonJS dependency's
// `__importDefault(require("next/legacy/image")).default` is the component.
export const __esModule = true;

export default LegacyImage;
