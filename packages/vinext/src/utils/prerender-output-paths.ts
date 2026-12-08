import path from "pathslash";

/**
 * A prerendered URL with a `.` or `..` segment, which `posix.normalize` would
 * resolve to another path; a `..` segment can climb out of the output
 * directory. Next.js's `normalizePagePath` throws the same message, which
 * fails `next build` in every output mode.
 */
export class PagePathMismatchError extends Error {}

/**
 * Map a prerendered URL to the file path its artifacts are written under, as
 * Next.js's `normalizePagePath` does. `/index` becomes `/index/index` (and
 * `/index/foo` becomes `/index/index/foo`) so it never shares `/`'s files.
 * Unlike Next.js, dynamic fallback-shell paths such as `/index/[slug]` are
 * also prefixed; build and seed both use this mapping, so they stay in step.
 * Throws a {@link PagePathMismatchError} for a path with a dot segment.
 * Source: https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/page-path/normalize-page-path.ts
 */
function toOutputUrlPath(urlPath: string): string {
  const outputUrlPath = /^\/index(?:\/|$)/.test(urlPath) ? `/index${urlPath}` : urlPath;
  if (outputUrlPath.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new PagePathMismatchError(
      `Requested and resolved page mismatch: ${outputUrlPath} ${path.posix.normalize(outputUrlPath)}`,
    );
  }
  return outputUrlPath;
}

/** Throw a {@link PagePathMismatchError} when `urlPath` has a dot segment. */
export function assertNormalizedPagePath(urlPath: string): void {
  toOutputUrlPath(urlPath);
}

/**
 * Determine the HTML output file path for a prerendered URL.
 * Respects trailingSlash config.
 */
export function getOutputPath(urlPath: string, trailingSlash: boolean, basePath = ""): string {
  if (urlPath === "/" && basePath === "") return "index.html";
  const outputUrlPath =
    basePath === ""
      ? toOutputUrlPath(urlPath)
      : urlPath === "/"
        ? trailingSlash
          ? `${basePath}/`
          : basePath
        : `${basePath}${toOutputUrlPath(urlPath)}`;
  const clean = outputUrlPath.replace(/^\//, "").replace(/\/$/, "");
  if (trailingSlash) return `${clean}/index.html`;
  return `${clean}.html`;
}

/** Determine the Flight payload path for a prerendered App Router URL. */
export function getRscOutputPath(
  urlPath: string,
  options: { mode: "default" | "export"; trailingSlash: boolean; basePath?: string } = {
    mode: "default",
    trailingSlash: false,
  },
): string {
  if (options.mode === "export") {
    if (urlPath === "/") {
      const cleanBasePath = options.basePath?.replace(/^\//, "");
      return cleanBasePath ? `${cleanBasePath}/index.txt` : "index.txt";
    }
    const outputUrlPath = `${options.basePath ?? ""}${toOutputUrlPath(urlPath)}`;
    const clean = outputUrlPath.replace(/^\//, "").replace(/\/$/, "");
    return options.trailingSlash ? `${clean}/index.txt` : `${clean}.txt`;
  }

  if (urlPath === "/") return "index.rsc";
  return toOutputUrlPath(urlPath).replace(/^\//, "") + ".rsc";
}

/**
 * Determine the private resume data cache path for a prerendered fallback
 * shell, which the shell entry's `postponed` value is seeded from.
 */
export function getPostponedOutputPath(urlPath: string): string {
  if (urlPath === "/") return "index.postponed";
  return toOutputUrlPath(urlPath).replace(/^\//, "") + ".postponed";
}

/**
 * Determine the payload path of a Cache Components page's static shell, the
 * RSC payload its per-segment responses were split from. It is seeded as the
 * static shell entry's `rscData` (`appIsrStaticShellRscKey`).
 */
export function getStaticShellRscOutputPath(urlPath: string): string {
  if (urlPath === "/") return "index.static-shell.rsc";
  return toOutputUrlPath(urlPath).replace(/^\//, "") + ".static-shell.rsc";
}

/**
 * Determine the file of one per-segment prefetch response, Next.js's
 * `<route>.segments<key>.segment.rsc` layout beside the route's `.rsc`
 * (the deploy suite's `vary-params-base-dynamic` derives it from the request). The route
 * part goes through the same mapping as the `.rsc` file, so `/index` and `/`
 * never share a directory. `segmentKey` is the `Next-Router-Segment-Prefetch`
 * value (`/_tree`, `/_index`, `/$d$slug/__PAGE__`, ...); a key with a `.` or
 * `..` part throws a {@link PagePathMismatchError}.
 */
export function getSegmentOutputPath(urlPath: string, segmentKey: string): string {
  const base = urlPath === "/" ? "/index" : toOutputUrlPath(urlPath);
  const filePath = `${base}.segments${segmentKey}.segment.rsc`;
  toOutputUrlPath(filePath);
  return filePath.replace(/^\//, "");
}

/**
 * Determine the file of one per-segment prefetch response in `output:
 * "export"`, which a static host serves by URL: Next.js's
 * `<route>/__next<key with "/" as ".">.txt` (export/index.ts, beside
 * `convertSegmentPathToStaticExportFilename`), the URL its client requests in
 * export mode (segment-cache/cache.ts, `addSegmentPathToUrlInOutputExportMode`).
 * Like Next.js it uses the route as requested, so neither trailingSlash nor
 * the `/index` mapping applies, and the key, having no `/` left, stays in the
 * route's directory. A route with a dot segment throws a
 * {@link PagePathMismatchError}.
 */
export function getStaticExportSegmentOutputPath(urlPath: string, segmentKey: string): string {
  toOutputUrlPath(urlPath);
  const routeDir = urlPath.replace(/^\/+|\/+$/g, "");
  const fileName = `__next${segmentKey.replace(/\//g, ".")}.txt`;
  return routeDir === "" ? fileName : `${routeDir}/${fileName}`;
}

/** Determine the binary artifact path for a prerendered App Route response. */
export function getAppRouteOutputPath(urlPath: string): string {
  if (urlPath === "/") return "index.route";
  return toOutputUrlPath(urlPath).replace(/^\//, "") + ".route";
}
