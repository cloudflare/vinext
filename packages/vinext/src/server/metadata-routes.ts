/**
 * File-based metadata route handling.
 *
 * Next.js supports special files in the app/ directory that auto-generate
 * metadata routes:
 *   - sitemap.ts/.xml → /sitemap.xml (application/xml)
 *   - robots.ts/.txt  → /robots.txt  (text/plain)
 *   - manifest.ts/.json/.webmanifest → /manifest.webmanifest (application/manifest+json)
 *   - icon.tsx/.png   → /icon (image/*)
 *   - opengraph-image.tsx/.png → /opengraph-image (image/*)
 *   - opengraph-video.mp4/.webm → /opengraph-video.mp4/.webm (video/*)
 *   - twitter-image.tsx/.png → /twitter-image (image/*)
 *   - apple-icon.tsx/.png → /apple-icon (image/*)
 *   - favicon.ico → /favicon.ico (image/x-icon)
 *
 * Dynamic versions (ts/tsx/js) export a default function that returns the data.
 * Static versions (xml/txt/json/png/etc.) are served as-is.
 */
import fs from "node:fs";
import path from "pathslash";
import { normalizePageExtensions } from "../routing/file-matcher.js";
import { matchRoutePattern } from "../routing/route-pattern.js";

// -------------------------------------------------------------------
// Types matching Next.js MetadataRoute
// -------------------------------------------------------------------

export type SitemapEntry = {
  url: string;
  lastModified?: string | Date;
  changeFrequency?: "always" | "hourly" | "daily" | "weekly" | "monthly" | "yearly" | "never";
  priority?: number;
  alternates?: {
    languages?: Record<string, string>;
  };
  images?: string[];
  videos?: Array<{
    title: string;
    thumbnail_loc: string;
    description: string;
    content_loc?: string;
    player_loc?: string;
    duration?: number;
    expiration_date?: string | Date;
    rating?: number;
    view_count?: number;
    publication_date?: string | Date;
    family_friendly?: "yes" | "no";
    restriction?: { relationship: "allow" | "deny"; content: string };
    platform?: { relationship: "allow" | "deny"; content: string };
    requires_subscription?: "yes" | "no";
    uploader?: {
      info?: string;
      content?: string;
    };
    live?: "yes" | "no";
    tag?: string;
  }>;
};

type RobotsRule = {
  userAgent?: string | string[];
  allow?: string | string[];
  disallow?: string | string[];
  crawlDelay?: number;
  other?: Record<string, string | number | Array<string | number>>;
};

export type RobotsConfig = {
  rules: RobotsRule | RobotsRule[];
  sitemap?: string | string[];
  host?: string;
};

export type ManifestConfig = {
  name?: string;
  short_name?: string;
  description?: string;
  start_url?: string;
  display?: "fullscreen" | "standalone" | "minimal-ui" | "browser";
  background_color?: string;
  theme_color?: string;
  icons?: Array<{
    src: string;
    sizes?: string;
    type?: string;
    purpose?: string;
  }>;
  [key: string]: unknown;
};

// -------------------------------------------------------------------
// Known metadata file patterns
// -------------------------------------------------------------------

/** Map of metadata file base names to their URL path and content type. */
export const METADATA_FILE_MAP: Record<
  string,
  {
    /** URL path this file is served at */
    urlPath: string;
    /** Content type for the response */
    contentType: string;
    /** Whether this can be dynamic (a file with one of the `pageExtensions`) */
    canBeDynamic: boolean;
    /** File extensions for static variants */
    staticExtensions: string[];
    /** Whether this can be nested in sub-segments */
    nestable: boolean;
  }
> = {
  sitemap: {
    urlPath: "/sitemap.xml",
    contentType: "application/xml",
    canBeDynamic: true,
    staticExtensions: [".xml"],
    nestable: true,
  },
  robots: {
    urlPath: "/robots.txt",
    contentType: "text/plain",
    canBeDynamic: true,
    staticExtensions: [".txt"],
    nestable: false,
  },
  manifest: {
    urlPath: "/manifest.webmanifest",
    contentType: "application/manifest+json",
    canBeDynamic: true,
    staticExtensions: [".json", ".webmanifest"],
    nestable: false,
  },
  favicon: {
    urlPath: "/favicon.ico",
    contentType: "image/x-icon",
    canBeDynamic: false,
    staticExtensions: [".ico"],
    nestable: false,
  },
  icon: {
    urlPath: "/icon",
    contentType: "image/png",
    canBeDynamic: true,
    staticExtensions: [".ico", ".jpg", ".jpeg", ".png", ".svg"],
    nestable: true,
  },
  "opengraph-image": {
    urlPath: "/opengraph-image",
    contentType: "image/png",
    canBeDynamic: true,
    staticExtensions: [".jpg", ".jpeg", ".png", ".gif"],
    nestable: true,
  },
  "opengraph-video": {
    urlPath: "/opengraph-video",
    contentType: "video/mp4",
    canBeDynamic: false,
    staticExtensions: [".mp4", ".webm"],
    nestable: true,
  },
  "twitter-image": {
    urlPath: "/twitter-image",
    contentType: "image/png",
    canBeDynamic: true,
    staticExtensions: [".jpg", ".jpeg", ".png", ".gif"],
    nestable: true,
  },
  "apple-icon": {
    urlPath: "/apple-icon",
    contentType: "image/png",
    canBeDynamic: true,
    staticExtensions: [".jpg", ".jpeg", ".png"],
    nestable: true,
  },
};

// -------------------------------------------------------------------
// Serializers
// -------------------------------------------------------------------

/** Escape the five XML special characters in text content and attribute values. */
function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Convert a sitemap array to XML string.
 */
export function sitemapToXml(entries: SitemapEntry[]): string {
  const hasAlternates = entries.some((entry) => Object.keys(entry.alternates ?? {}).length > 0);
  const hasImages = entries.some((entry) => Boolean(entry.images?.length));
  const hasVideos = entries.some((entry) => Boolean(entry.videos?.length));
  let content = "";

  content += '<?xml version="1.0" encoding="UTF-8"?>\n';
  content += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
  if (hasImages) {
    content += ' xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"';
  }
  if (hasVideos) {
    content += ' xmlns:video="http://www.google.com/schemas/sitemap-video/1.1"';
  }
  if (hasAlternates) {
    content += ' xmlns:xhtml="http://www.w3.org/1999/xhtml">\n';
  } else {
    content += ">\n";
  }

  for (const entry of entries) {
    content += "<url>\n";
    content += `<loc>${escapeXml(entry.url)}</loc>\n`;

    const languages = entry.alternates?.languages;
    if (languages && Object.keys(languages).length) {
      for (const language in languages) {
        content += `<xhtml:link rel="alternate" hreflang="${escapeXml(language)}" href="${escapeXml(languages[language])}" />\n`;
      }
    }

    if (entry.images?.length) {
      for (const image of entry.images) {
        content += `<image:image>\n<image:loc>${escapeXml(image)}</image:loc>\n</image:image>\n`;
      }
    }

    if (entry.videos?.length) {
      for (const video of entry.videos) {
        const videoFields = [
          "<video:video>",
          `<video:title>${escapeXml(String(video.title))}</video:title>`,
          `<video:thumbnail_loc>${escapeXml(String(video.thumbnail_loc))}</video:thumbnail_loc>`,
          `<video:description>${escapeXml(String(video.description))}</video:description>`,
          video.content_loc &&
            `<video:content_loc>${escapeXml(String(video.content_loc))}</video:content_loc>`,
          video.player_loc &&
            `<video:player_loc>${escapeXml(String(video.player_loc))}</video:player_loc>`,
          video.duration && `<video:duration>${video.duration}</video:duration>`,
          video.view_count && `<video:view_count>${video.view_count}</video:view_count>`,
          video.tag && `<video:tag>${escapeXml(String(video.tag))}</video:tag>`,
          video.rating && `<video:rating>${video.rating}</video:rating>`,
          video.expiration_date &&
            `<video:expiration_date>${escapeXml(String(video.expiration_date))}</video:expiration_date>`,
          video.publication_date &&
            `<video:publication_date>${escapeXml(String(video.publication_date))}</video:publication_date>`,
          video.family_friendly &&
            `<video:family_friendly>${video.family_friendly}</video:family_friendly>`,
          video.requires_subscription &&
            `<video:requires_subscription>${video.requires_subscription}</video:requires_subscription>`,
          video.live && `<video:live>${video.live}</video:live>`,
          video.restriction &&
            `<video:restriction relationship="${escapeXml(String(video.restriction.relationship))}">${escapeXml(String(video.restriction.content))}</video:restriction>`,
          video.platform &&
            `<video:platform relationship="${escapeXml(String(video.platform.relationship))}">${escapeXml(String(video.platform.content))}</video:platform>`,
          video.uploader &&
            `<video:uploader${video.uploader.info ? ` info="${escapeXml(String(video.uploader.info))}"` : ""}>${escapeXml(String(video.uploader.content))}</video:uploader>`,
          "</video:video>\n",
        ].filter(Boolean);
        content += videoFields.join("\n");
      }
    }

    if (entry.lastModified) {
      content += `<lastmod>${serializeDate(entry.lastModified)}</lastmod>\n`;
    }
    if (entry.changeFrequency) {
      content += `<changefreq>${entry.changeFrequency}</changefreq>\n`;
    }
    if (typeof entry.priority === "number") {
      content += `<priority>${entry.priority}</priority>\n`;
    }
    content += "</url>\n";
  }

  content += "</urlset>\n";
  return content;
}

/**
 * Convert a robots config to text format.
 */
export function robotsToText(config: RobotsConfig): string {
  const lines: string[] = [];
  const rules = Array.isArray(config.rules) ? config.rules : [config.rules];

  for (const rule of rules) {
    const agents = Array.isArray(rule.userAgent) ? rule.userAgent : [rule.userAgent ?? "*"];

    for (const agent of agents) {
      lines.push(`User-Agent: ${agent}`);
    }

    if (rule.allow) {
      const allows = Array.isArray(rule.allow) ? rule.allow : [rule.allow];
      for (const allow of allows) {
        lines.push(`Allow: ${allow}`);
      }
    }

    if (rule.disallow) {
      const disallows = Array.isArray(rule.disallow) ? rule.disallow : [rule.disallow];
      for (const disallow of disallows) {
        lines.push(`Disallow: ${disallow}`);
      }
    }

    if (rule.crawlDelay !== undefined) {
      lines.push(`Crawl-delay: ${rule.crawlDelay}`);
    }

    if (rule.other) {
      for (const key of Object.keys(rule.other)) {
        const value = rule.other[key];
        if (value == null) continue;
        const values = Array.isArray(value) ? value : [value];
        for (const v of values) {
          lines.push(`${key}: ${v}`);
        }
      }
    }

    lines.push("");
  }

  if (config.host) {
    lines.push(`Host: ${config.host}`);
  }

  if (config.sitemap) {
    const sitemaps = Array.isArray(config.sitemap) ? config.sitemap : [config.sitemap];
    for (const sitemap of sitemaps) {
      lines.push(`Sitemap: ${sitemap}`);
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Convert a manifest config to JSON string.
 */
export function manifestToJson(config: ManifestConfig): string {
  return JSON.stringify(config, null, 2);
}

function serializeDate(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

// -------------------------------------------------------------------
// Static metadata URL resolution
//
// Ported from Next.js: packages/next/src/lib/metadata/get-metadata-route.ts
// https://github.com/vercel/next.js/blob/7873aea/packages/next/src/lib/metadata/get-metadata-route.ts
//
// Static metadata files (like favicon.ico, icon.png) under dynamic parents
// get a fixed URL with "-" placeholders instead of literal "[param]" segments.
// Route groups and parallel route parents trigger a unique hash suffix to
// avoid collisions.
// -------------------------------------------------------------------

/**
 * Regular expression pattern used to match route parameters.
 * Matches both single parameters and parameter groups.
 * Examples:
 *   - `[[...slug]]` matches parameter group with key 'slug', repeat: true, optional: true
 *   - `[...slug]` matches parameter group with key 'slug', repeat: true, optional: false
 *   - `[[foo]]` matches parameter with key 'foo', repeat: false, optional: true
 *   - `[bar]` matches parameter with key 'bar', repeat: false, optional: false
 */
const PARAMETER_PATTERN = /^([^[]*)\[((?:\[[^\]]*\])|[^\]]+)\](.*)$/;

function isGroupSegment(segment: string): boolean {
  return segment.startsWith("(") && segment.endsWith(")");
}

function isParallelRouteSegment(segment: string): boolean {
  return segment.startsWith("@") && segment !== "@children";
}

function normalizeStaticMetadataRouteSegment(segment: string): string {
  let normalizedSegment = segment;
  let match = normalizedSegment.match(PARAMETER_PATTERN);
  while (match) {
    normalizedSegment = `${match[1]}-${match[3]}`;
    match = normalizedSegment.match(PARAMETER_PATTERN);
  }
  return normalizedSegment;
}

function getStaticMetadataRoute(appDirPath: string): string {
  const segments = appDirPath.split("/").filter(Boolean);
  const normalizedSegments: string[] = [];
  for (const seg of segments) {
    // Strip route groups and all parallel route slots (including @children)
    // from the URL path. The @children slot is the default parallel route
    // and must also be invisible in the URL, matching Next.js behavior.
    if (isGroupSegment(seg) || seg.startsWith("@")) continue;
    normalizedSegments.push(normalizeStaticMetadataRouteSegment(seg));
  }
  return normalizedSegments.length > 0 ? `/${normalizedSegments.join("/")}` : "";
}

function hashMetadataRouteParentPath(parentPathname: string): string {
  let hash = 5381;
  for (let i = 0; i < parentPathname.length; i++) {
    hash = ((hash << 5) + hash + parentPathname.charCodeAt(i)) & 0xffffffff;
  }
  return (hash >>> 0).toString(36).slice(0, 6);
}

function getMetadataRouteSuffix(page: string): string {
  const lastSlash = page.lastIndexOf("/");
  const parentPathname = lastSlash > 0 ? page.slice(0, lastSlash) : "";
  if (page.endsWith("/sitemap") || page.endsWith("/sitemap.xml")) return "";
  const segments = parentPathname.split("/");
  const hasInvisibleParent = segments.some(
    (seg) => isGroupSegment(seg) || isParallelRouteSegment(seg),
  );
  if (!hasInvisibleParent) return "";
  return hashMetadataRouteParentPath(parentPathname);
}

function computeMetadataRouteSuffix(
  appDirPath: string,
  leafName: string,
): { route: string; suffix: string } {
  const route = getStaticMetadataRoute(appDirPath);
  const pagePath =
    appDirPath === "" || appDirPath === "/" ? `/${leafName}` : `${appDirPath}/${leafName}`;
  const suffix = getMetadataRouteSuffix(pagePath);
  return { route, suffix };
}

function getMetadataRouteFilename(appDirPath: string, lastSegment: string): string {
  const ext = path.extname(lastSegment);
  const name = lastSegment.slice(0, -ext.length || undefined);
  const { suffix } = computeMetadataRouteSuffix(appDirPath, name);
  const routeSuffix = suffix ? `-${suffix}` : "";
  return `${name}${routeSuffix}${ext}`;
}

/**
 * Compute the static URL for a metadata file given its app directory
 * parent path and filename.
 *
 * Example:
 *   fillStaticMetadataSegment("/", "favicon.ico") -> "/favicon.ico"
 *   fillStaticMetadataSegment("/blog/[slug]", "favicon.ico") -> "/blog/-/favicon.ico"
 *   fillStaticMetadataSegment("/(group)/group", "icon.png") -> "/group/icon-131tc6.png"
 */
export function fillStaticMetadataSegment(appDirPath: string, lastSegment: string): string {
  const route = getStaticMetadataRoute(appDirPath);
  const filename = getMetadataRouteFilename(appDirPath, lastSegment);
  return route === "" ? `/${filename}` : `${route}/${filename}`;
}

// -------------------------------------------------------------------
// Metadata route discovery
// -------------------------------------------------------------------

export type MetadataFileRoute = {
  /** Type of metadata file */
  type: string;
  /** Whether this is a dynamic (code-generated) route */
  isDynamic: boolean;
  /** Imported dynamic module for code-generated metadata routes. */
  module?: Record<string, unknown>;
  /** Absolute file path */
  filePath: string;
  /** Route prefix where this metadata applies, preserving dynamic segment names. */
  routePrefix: string;
  /** Raw app tree segments where this metadata file is colocated. */
  routeSegments?: string[];
  /** Pattern parts for matching dynamic metadata routes at request time. */
  patternParts?: string[];
  /** URL path this file is served at */
  servedUrl: string;
  /** Content type for the response */
  contentType: string;
  /** Optional metadata used to inject file-based routes into <head>. */
  headData?: MetadataRouteHeadData;
  /** Optional content hash for cache-busting metadata links. */
  contentHash?: string;
  /** Sibling .alt.txt file for static social image metadata routes. */
  altFilePath?: string;
};

export type MetadataRouteHeadData =
  | {
      kind: "favicon" | "icon" | "apple";
      href: string;
      type?: string;
      sizes?: string;
    }
  | {
      kind: "openGraph" | "twitter";
      href: string;
      type?: string;
      width?: number;
      height?: number;
      alt?: string;
    }
  | {
      kind: "openGraphVideo";
      href: string;
      type: string;
    }
  | {
      kind: "manifest";
      href: string;
    };

export function getMetadataRouteKind(
  route: Pick<MetadataFileRoute, "type">,
): MetadataRouteHeadData["kind"] | null {
  if (route.type === "favicon") return "favicon";
  if (route.type === "icon") return "icon";
  if (route.type === "apple-icon") return "apple";
  if (route.type === "opengraph-image") return "openGraph";
  if (route.type === "opengraph-video") return "openGraphVideo";
  if (route.type === "twitter-image") return "twitter";
  if (route.type === "manifest") return "manifest";
  return null;
}

export function getMetadataImageRouteKind(
  route: Pick<MetadataFileRoute, "type">,
): Extract<MetadataRouteHeadData["kind"], "icon" | "apple" | "openGraph" | "twitter"> | null {
  const kind = getMetadataRouteKind(route);
  if (kind === "icon" || kind === "apple" || kind === "openGraph" || kind === "twitter") {
    return kind;
  }
  return null;
}

/**
 * The query a page links a metadata route with (file-based-metadata): image,
 * video and icon links carry the source file's content hash
 * (`/opengraph-image?<hash>`), sitemaps, robots and manifests none.
 */
export function metadataRouteLinkSearch(
  route: Pick<MetadataFileRoute, "contentHash" | "type">,
): string | undefined {
  return route.contentHash &&
    [
      "apple-icon",
      "favicon",
      "icon",
      "opengraph-image",
      "opengraph-video",
      "twitter-image",
    ].includes(route.type)
    ? `?${route.contentHash}`
    : undefined;
}

const metadataImageIdPattern = /^[a-zA-Z0-9-_.]+$/;

export function isValidMetadataImageId(id: string): boolean {
  return metadataImageIdPattern.test(id);
}

export function matchMetadataRoutePattern(
  urlParts: string[],
  patternParts: string[],
): Record<string, string | string[]> | null {
  return matchRoutePattern(urlParts, patternParts);
}

function metadataRouteSuffix(parentSegments: string[], metaType: string): string {
  if (metaType === "sitemap") {
    // Sitemap is exempt per Next.js (robots/manifest are root-only, so
    // invisible parents never apply — but we keep the exemption list
    // matching getMetadataRouteSuffix for defensive consistency).
    return "";
  }

  const hasInvisibleParent = parentSegments.some(
    (segment) =>
      (segment.startsWith("(") && segment.endsWith(")")) ||
      (segment.startsWith("@") && segment !== "@children"),
  );
  if (!hasInvisibleParent) return "";

  return hashMetadataRouteParentPath(`/${parentSegments.join("/")}`);
}

function withMetadataSuffix(urlPath: string, suffix: string): string {
  if (!suffix) return urlPath;
  const parsed = path.parse(urlPath);
  return path.join(parsed.dir || "/", `${parsed.name}-${suffix}${parsed.ext}`);
}

function getMetadataServedUrl(
  metaType: string,
  config: { urlPath: string },
  ext: string,
  isDynamic: boolean,
  suffix: string,
  routeBaseName: string,
): string {
  if (
    isDynamic &&
    (metaType === "icon" ||
      metaType === "apple-icon" ||
      metaType === "opengraph-image" ||
      metaType === "twitter-image")
  ) {
    return withMetadataSuffix(`/${routeBaseName}`, suffix);
  }

  if (isDynamic) {
    return withMetadataSuffix(config.urlPath, suffix);
  }

  if (metaType === "manifest") {
    return withMetadataSuffix(`/${routeBaseName}${ext}`, suffix);
  }

  if (
    metaType === "icon" ||
    metaType === "apple-icon" ||
    metaType === "opengraph-image" ||
    metaType === "opengraph-video" ||
    metaType === "twitter-image"
  ) {
    return withMetadataSuffix(`/${routeBaseName}${ext}`, suffix);
  }

  return withMetadataSuffix(config.urlPath, suffix);
}

export function matchMetadataFileBaseName(metaType: string, baseName: string): string | null {
  if (baseName === metaType) {
    return baseName;
  }
  if (!baseName.startsWith(metaType)) return null;

  if (
    metaType === "icon" ||
    metaType === "apple-icon" ||
    metaType === "opengraph-image" ||
    metaType === "twitter-image"
  ) {
    const suffix = baseName.slice(metaType.length);
    if (/^\d$/.test(suffix)) {
      return baseName;
    }
  }

  return null;
}

export type MetadataFileMatch = {
  /** The file name without its extension (`icon`, `icon1`, `sitemap`). */
  routeBaseName: string;
  /** The matched extension, with its leading dot (`.png`, `.tsx`, `.page.tsx`). */
  ext: string;
  isDynamic: boolean;
};

/**
 * Match a file name against one metadata file type. A static variant uses one
 * of the type's fixed `staticExtensions`; a dynamic variant uses one of the
 * configured `pageExtensions` (normalized, without leading dots).
 *
 * Ported from Next.js `getCompiledRegexes` in
 * packages/next/src/lib/metadata/is-metadata-route.ts (next@16.2.7), which
 * builds every dynamic metadata pattern from `pageExtensions`, so a file whose
 * extension is not a page extension is no metadata route.
 *
 * A page extension wins over a static one (`robots.txt` with `txt` is a route
 * handler), as `isDynamicRouteExtension` is `pageExtensions.includes(ext)` in
 * Next.js `createAppRouteCode`
 * (packages/next/src/build/webpack/loaders/next-app-loader/create-app-route-code.ts).
 * `favicon.ico` is the exception: vinext keeps serving it as a static file
 * even with `ico` as a page extension. Next.js 16.2.7 has no dynamic favicon
 * route either; it fails the build for that setup with both webpack and
 * Turbopack, because `getPageFromPath` (build/route-discovery.ts) strips the
 * `.ico` page extension to the page key `/favicon`, which `isMetadataPage`
 * rejects (`FAVICON_REGEX` needs `.ico`), so the file becomes the page
 * `/favicon` rather than the `/favicon.ico` route.
 */
export function matchMetadataFile(
  metaType: string,
  fileName: string,
  pageExtensions: readonly string[],
): MetadataFileMatch | null {
  const config = METADATA_FILE_MAP[metaType];
  if (!config) return null;

  for (const extension of config.canBeDynamic ? pageExtensions : []) {
    const ext = `.${extension}`;
    if (!fileName.endsWith(ext)) continue;
    const routeBaseName = matchMetadataFileBaseName(metaType, fileName.slice(0, -ext.length));
    if (routeBaseName) return { routeBaseName, ext, isDynamic: true };
  }

  const staticExt = path.extname(fileName);
  if (staticExt && config.staticExtensions.includes(staticExt)) {
    const routeBaseName = matchMetadataFileBaseName(metaType, fileName.slice(0, -staticExt.length));
    if (routeBaseName) return { routeBaseName, ext: staticExt, isDynamic: false };
  }
  return null;
}

// Cache the metadata-file scan per appDir. `scanMetadataFiles` runs once per
// build pass that loads the RSC entry (measured: twice per Vite build), and
// an app's metadata files don't change within a build, so memoizing the full
// recursive scan avoids re-walking the whole app tree — mirroring app-router's
// `cachedGraph`. In dev it is invalidated alongside the route graph when app
// files change (see `invalidateMetadataFileCache`).
// The page extensions decide which files are dynamic, so they are part of the key.
let cachedMetadataRoutes: MetadataFileRoute[] | null = null;
let cachedMetadataAppDir: string | null = null;
let cachedMetadataPageExtensionsKey: string | null = null;

/** Clear the {@link scanMetadataFiles} cache (call when app files change in dev). */
export function invalidateMetadataFileCache(): void {
  cachedMetadataRoutes = null;
  cachedMetadataAppDir = null;
  cachedMetadataPageExtensionsKey = null;
}

// Next.js `INTERCEPTION_ROUTE_MARKERS`, in its order.
const INTERCEPTION_ROUTE_MARKERS = ["(..)(..)", "(.)", "(..)", "(...)"] as const;

function findInterceptionMarker(segment: string): string | undefined {
  return INTERCEPTION_ROUTE_MARKERS.find((marker) => segment.startsWith(marker));
}

/**
 * Decode a percent-encoded dynamic placeholder (`%5B...slug%5D`) so it is
 * validated as the param it spells, as `next build` does. Only validation
 * decodes: the directory is still routed as a static segment, as in Next.js.
 *
 * Ported from Next.js `normalizeEncodedDynamicPlaceholder` in
 * packages/next/src/shared/lib/router/routes/app.ts (next@16.2.7).
 */
function normalizeEncodedDynamicPlaceholder(segment: string): string {
  if (!/%5b|%5d/i.test(segment)) return segment;
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return segment;
  }
  // As Next's `getSegmentParam`: a marker prefix doesn't hide the param.
  const marker = findInterceptionMarker(decoded);
  const param = marker ? decoded.slice(marker.length) : decoded;
  return param.startsWith("[") && param.endsWith("]") ? decoded : segment;
}

/**
 * Reject a metadata route whose URL has a segment after a catch-all, as
 * `next build` does. Next.js validates every app path, metadata routes
 * included, and a metadata file below `[...slug]` or `[[...slug]]` always
 * leaves its file name after the catch-all.
 *
 * Ported from Next.js `validateAppRoute` in
 * packages/next/src/build/validate-app-paths.ts (next@16.2.7). As there, an
 * interception route (`/x/(.)[...slug]/icon`) is split at its marker, as
 * `parseAppRoute` does, and each part is validated on its own, so the error
 * names the intercepted part (`[...slug]/icon`). A percent-encoded placeholder
 * (`%5B...slug%5D`) counts as the param it decodes to, and the error keeps the
 * route as written.
 */
function validateMetadataRouteCatchAll(route: string): void {
  const segments = route.split("/").filter(Boolean).map(normalizeEncodedDynamicPlaceholder);
  // As in `parseAppRoute`, the route as written must split in exactly two at
  // every marker, so a marker only revealed by decoding (`%28.%29%5Bslug%5D`)
  // is rejected. The last marked segment decides the split.
  let interceptionMarker: string | undefined;
  for (const segment of segments) {
    const marker = findInterceptionMarker(segment);
    if (!marker) continue;
    if (route.split(marker).length !== 2) {
      throw new Error(`Invalid interception route: ${route}`);
    }
    interceptionMarker = marker;
  }
  if (interceptionMarker) {
    const parts = route.split(interceptionMarker);
    validateMetadataRouteCatchAll(parts[0]);
    validateMetadataRouteCatchAll(parts[1]);
    return;
  }

  let hasCatchAll = false;
  let hasOptionalCatchAllInPath = false;
  let catchAllPosition = -1;
  for (let i = 0; i < segments.length; i++) {
    // As in Next's `getSegmentParam`, a marker prefix doesn't hide the param.
    const marker = findInterceptionMarker(segments[i]);
    const segment = marker ? segments[i].slice(marker.length) : segments[i];
    if (segment.startsWith("[[...") && segment.endsWith("]]")) {
      hasOptionalCatchAllInPath = true;
      catchAllPosition = i;
    } else if (segment.startsWith("[...") && segment.endsWith("]")) {
      hasCatchAll = true;
      catchAllPosition = i;
    }
    if (hasCatchAll && i > catchAllPosition) {
      throw new Error(`Catch-all must be the last part of the URL in route "${route}".`);
    }
    if (hasOptionalCatchAllInPath && i > catchAllPosition) {
      throw new Error(`Optional catch-all must be the last part of the URL in route "${route}".`);
    }
  }
}

/**
 * Scan an app directory for metadata files. Dynamic metadata files are the ones
 * with one of the configured `pageExtensions` (Next.js defaults when omitted).
 */
export function scanMetadataFiles(
  appDir: string,
  pageExtensions?: readonly string[] | null,
): MetadataFileRoute[] {
  const extensions = normalizePageExtensions(pageExtensions);
  const pageExtensionsKey = JSON.stringify(extensions);
  if (
    cachedMetadataRoutes &&
    cachedMetadataAppDir === appDir &&
    cachedMetadataPageExtensionsKey === pageExtensionsKey
  ) {
    return cachedMetadataRoutes;
  }

  const routes: MetadataFileRoute[] = [];

  // Scan the app directory recursively
  function scan(dir: string, urlPrefix: string, parentSegments: string[]): void {
    if (!fs.existsSync(dir)) return;

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    // The convention uses one static video per segment, preferring MP4.
    const hasMp4 = entries.some(
      (entry) => !entry.isDirectory() && entry.name === "opengraph-video.mp4",
    );
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const dirName = entry.name;
        if (dirName.startsWith("_")) continue;

        const isRouteGroup = dirName.startsWith("(") && dirName.endsWith(")");
        const isParallelRoute = dirName.startsWith("@");
        const nextUrlPrefix =
          isRouteGroup || isParallelRoute ? urlPrefix : `${urlPrefix}/${dirName}`;
        scan(path.join(dir, dirName), nextUrlPrefix, [...parentSegments, dirName]);
        continue;
      }

      // Check each metadata file pattern
      const fileName = entry.name;
      if (hasMp4 && fileName === "opengraph-video.webm") continue;

      for (const [metaType, config] of Object.entries(METADATA_FILE_MAP)) {
        // Check nestability — non-nestable types only at root
        if (!config.nestable && urlPrefix !== "") continue;

        // Check if this is a static or dynamic variant
        const match = matchMetadataFile(metaType, fileName, extensions);
        if (!match) continue;
        const { routeBaseName, ext, isDynamic } = match;
        const isStatic = !isDynamic;
        const appDirPath = parentSegments.length > 0 ? `/${parentSegments.join("/")}` : "";
        const suffix = metadataRouteSuffix(parentSegments, metaType);
        const urlPath = getMetadataServedUrl(
          metaType,
          config,
          ext,
          isDynamic,
          suffix,
          routeBaseName,
        );
        validateMetadataRouteCatchAll(`${urlPrefix}${urlPath}`);
        const servedUrl = isStatic
          ? fillStaticMetadataSegment(appDirPath, `${routeBaseName}${ext}`)
          : urlPrefix === ""
            ? urlPath
            : `${urlPrefix}${urlPath}`;
        const altFilePath =
          isStatic && (metaType === "opengraph-image" || metaType === "twitter-image")
            ? resolveStaticMetadataAltFilePath(dir, routeBaseName)
            : undefined;

        routes.push({
          type: metaType,
          isDynamic,
          filePath: path.join(dir, fileName),
          routePrefix: urlPrefix,
          routeSegments: parentSegments,
          servedUrl,
          contentType:
            isStatic && metaType === "manifest"
              ? config.contentType
              : isStatic
                ? getStaticContentType(ext, config.contentType)
                : config.contentType,
          altFilePath,
        });
      }
    }
  }

  scan(appDir, "", []);

  // Deduplicate: if both dynamic and static variants exist at the same URL,
  // keep only the dynamic one (matches Next.js behavior).
  const byUrl = new Map<string, MetadataFileRoute>();
  for (const route of routes) {
    const existing = byUrl.get(route.servedUrl);
    if (!existing) {
      byUrl.set(route.servedUrl, route);
    } else if (route.isDynamic && !existing.isDynamic) {
      // Dynamic takes priority over static
      byUrl.set(route.servedUrl, route);
    }
    // If both are static or both dynamic, keep the first one found
  }
  // Request matching takes the first route that matches, so order routes the
  // way Next.js matches them rather than in directory-scan order (where "["
  // sorts before letters and a [slug] sibling would shadow a static segment).
  cachedMetadataRoutes = Array.from(byUrl.values()).sort((a, b) =>
    compareMetadataRouteDirectories(a.routePrefix, b.routePrefix),
  );
  cachedMetadataAppDir = appDir;
  cachedMetadataPageExtensionsKey = pageExtensionsKey;
  return cachedMetadataRoutes;
}

/**
 * Sort rank of one token of a route's source directory, from the ordering of
 * Next.js' `getSortedRoutes` (`UrlNode.smoosh` in
 * shared/lib/router/utils/sorted-routes.ts): static segments, then `[param]`,
 * then `[...param]`, then `[[...param]]`. `null` stands for the metadata files
 * of the directory itself. It ranks after static child directories, because
 * Next.js serves generated image ids as `<name>/[__metadata_id__]`, so an exact
 * nested route wins over them, and before dynamic child directories, where a
 * static file name wins over a `[param]` segment.
 */
function metadataDirectoryTokenRank(token: string | null): number {
  if (token === null) return 1;
  if (!token.startsWith("[") || !token.endsWith("]")) return 0;
  if (token.startsWith("[[...")) return 4;
  if (token.startsWith("[...")) return 3;
  return 2;
}

/**
 * Order metadata routes by the URL directory they are colocated in (its
 * `routePrefix`, which keeps dynamic segment names), comparing directories
 * token by token with {@link metadataDirectoryTokenRank} and static names
 * alphabetically. Routes of the same directory compare equal, so the stable
 * sort keeps their discovery order, which is the order their head tags render
 * in.
 */
function compareMetadataRouteDirectories(a: string, b: string): number {
  const aTokens: (string | null)[] = [...a.split("/").filter(Boolean), null];
  const bTokens: (string | null)[] = [...b.split("/").filter(Boolean), null];
  const length = Math.min(aTokens.length, bTokens.length);
  for (let i = 0; i < length; i++) {
    const aToken = aTokens[i];
    const bToken = bTokens[i];
    if (aToken === bToken) continue;
    const rankDiff = metadataDirectoryTokenRank(aToken) - metadataDirectoryTokenRank(bToken);
    if (rankDiff !== 0) return rankDiff;
    // Both are non-null here: null has a rank of its own.
    return aToken! < bToken! ? -1 : 1;
  }
  return 0;
}

function resolveStaticMetadataAltFilePath(dir: string, baseName: string): string | undefined {
  const altPath = path.join(dir, `${baseName}.alt.txt`);
  return fs.existsSync(altPath) ? altPath : undefined;
}

function getStaticContentType(ext: string, fallback: string): string {
  const map: Record<string, string> = {
    ".xml": "application/xml",
    ".txt": "text/plain",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".ico": "image/x-icon",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
  };
  return map[ext] ?? fallback;
}
