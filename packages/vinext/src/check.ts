/**
 * vinext check — compatibility scanner for Next.js apps
 *
 * Scans an existing Next.js app and produces a compatibility report
 * showing what will work, what needs changes, and an overall score.
 */

import { detectPackageManager, findDir, findViteConfigPath } from "./utils/project.js";
import { normalizePageExtensions } from "./routing/file-matcher.js";
import { POSTCSS_CONFIG_FILES } from "./plugins/postcss.js";
import { findBabelConfigFile } from "./plugins/babel.js";
import { parseProgram, unwrapExpression } from "./plugins/ast-utils.js";
import type { ESTree } from "vite";
import fs from "node:fs";
import ignore, { type Ignore } from "ignore";
import path from "pathslash";

// ── Support status definitions ─────────────────────────────────────────────

type Status = "supported" | "partial" | "unsupported";

type CheckItem = {
  name: string;
  status: Status;
  detail?: string;
  files?: string[];
};

export type CheckResult = {
  imports: CheckItem[];
  config: CheckItem[];
  libraries: CheckItem[];
  conventions: CheckItem[];
  /** Whether app/ or src/app/ exists, which makes vinext() register the RSC plugin. */
  hasAppDir?: boolean;
  summary: {
    supported: number;
    partial: number;
    unsupported: number;
    total: number;
    score: number;
  };
};

// ── Internal helpers ───────────────────────────────────────────────────────

/** Sort order for statuses: unsupported first, then partial, then supported. */
const STATUS_ORDER: Record<Status, number> = { unsupported: 0, partial: 1, supported: 2 };

/** Comparator for sorting items by status (unsupported first). */
function compareByStatus(a: { status: Status }, b: { status: Status }): number {
  return STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
}

type AppRouterFileType = "page" | "layout" | "route" | "loading" | "error" | "not-found";

/** `skipsDeclarationFiles` for check's dotted extension list. */
function isSkippedDeclarationFile(file: string, dottedExts: string[]): boolean {
  return file.endsWith(".d.ts") && dottedExts.includes(".ts");
}

// The conventions whose declaration files the route scanners skip
// (`scanWithExtensions`). Layouts and boundary files (loading, error,
// not-found) resolve through `findFileWithExts`, which keeps them.
const SCANNED_APP_ROUTER_FILE_TYPES: ReadonlySet<AppRouterFileType> = new Set(["page", "route"]);

/**
 * True if `relFile` (relative to the app directory) is an App Router file of
 * the given convention. Files inside private `_folder` segments are not routes.
 * `exts` are the dotted `pageExtensions` that vinext resolves conventions with.
 */
function isAppRouterFile(relFile: string, type: AppRouterFileType, exts: string[]): boolean {
  const segments = relFile.split("/");
  const basename = segments.pop() ?? "";
  if (segments.some((segment) => segment.startsWith("_"))) return false;
  if (SCANNED_APP_ROUTER_FILE_TYPES.has(type) && isSkippedDeclarationFile(basename, exts)) {
    return false;
  }
  return exts.some((ext) => basename === `${type}${ext}`);
}

/** The first `<name><ext>` file found in `dir` for the given page extensions. */
function findConventionFile(dir: string, name: string, exts: string[]): string | null {
  for (const ext of exts) {
    if (fs.existsSync(path.join(dir, `${name}${ext}`))) return `${name}${ext}`;
  }
  return null;
}

// ── Import support map ─────────────────────────────────────────────────────

const IMPORT_SUPPORT: Record<string, { status: Status; detail?: string }> = {
  next: { status: "supported", detail: "type-only exports (Metadata, NextPage, etc.)" },
  "next/link": { status: "supported" },
  "next/image": {
    status: "supported",
    detail:
      "local images served via /_next/image (resized when an images optimizer is configured); remote images with width and height via @unpic/react, other remote images (fill or dimensionless) as a plain <img>",
  },
  "next/legacy/image": {
    status: "supported",
    detail: "pre-Next.js 13 Image API with layout prop; translated to modern Image",
  },
  "next/router": { status: "supported" },
  "next/compat/router": {
    status: "supported",
    detail: "useRouter() returns null in App Router, router object in Pages Router",
  },
  "next/navigation": { status: "supported" },
  "next/headers": { status: "supported" },
  "next/server": {
    status: "supported",
    detail:
      "NextRequest, NextResponse, NextFetchEvent, userAgent, userAgentFromString, after, connection",
  },
  "next/cache": {
    status: "supported",
    detail:
      "revalidateTag, revalidatePath, updateTag, refresh, unstable_cache, unstable_noStore, io, cacheLife, cacheTag",
  },
  "next/dynamic": { status: "supported" },
  "next/head": { status: "supported" },
  "next/script": { status: "supported" },
  "next/font/google": {
    status: "supported",
    detail:
      "self-hosted with fallback metrics; falls back to the Google Fonts CDN when font options aren't statically analyzable or the network fetch fails",
  },
  "next/font/local": {
    status: "supported",
    detail:
      "className and variable modes both work; @font-face is generated at runtime; no adjusted fallback metrics (adjustFontFallback is ignored)",
  },
  "next/og": { status: "supported", detail: "ImageResponse via @vercel/og" },
  "next/config": {
    status: "partial",
    detail:
      "getConfig() returns empty publicRuntimeConfig/serverRuntimeConfig; runtime config was removed in Next.js 16, use environment variables",
  },
  "next/amp": { status: "unsupported", detail: "AMP is not supported" },
  "next/offline": {
    status: "partial",
    detail: "useOffline() hook available; offline retry behavior deferred",
  },
  "next/document": { status: "supported", detail: "custom _document.tsx" },
  "next/app": { status: "supported", detail: "custom _app.tsx" },
  "next/error": { status: "supported" },
  "next/form": { status: "supported", detail: "Form component with client-side navigation" },
  "next/web-vitals": { status: "supported", detail: "useReportWebVitals hook" },
  "next/constants": { status: "supported", detail: "PHASE_* constants" },
  "next/third-parties/google": {
    status: "unsupported",
    detail: "third-party script optimization not implemented",
  },
  "server-only": { status: "supported" },
  "client-only": { status: "supported" },
  // Internal next/dist/* paths used by libraries (testing utilities, older libs, etc.)
  "next/dist/shared/lib/router-context.shared-runtime": {
    status: "supported",
    detail: "RouterContext for Pages Router; used by testing utilities and older libraries",
  },
  "next/dist/shared/lib/app-router-context.shared-runtime": {
    status: "supported",
    detail: "AppRouterContext and layout contexts; used by testing utilities and UI libraries",
  },
  "next/dist/shared/lib/app-router-context": {
    status: "supported",
    detail: "AppRouterContext and layout contexts; used by testing utilities and UI libraries",
  },
  "next/dist/shared/lib/utils": {
    status: "supported",
    detail: "execOnce, getLocationOrigin and a subset of the other shared helpers",
  },
  "next/dist/server/api-utils": {
    status: "supported",
    detail: "NextApiRequestCookies / NextApiRequestQuery types",
  },
  "next/dist/server/web/spec-extension/cookies": {
    status: "supported",
    detail: "RequestCookies / ResponseCookies",
  },
  "next/dist/compiled/@edge-runtime/cookies": {
    status: "supported",
    detail: "RequestCookies / ResponseCookies",
  },
  "next/dist/server/app-render/work-unit-async-storage.external": {
    status: "supported",
    detail: "request-scoped AsyncLocalStorage for App Router server components",
  },
  "next/dist/client/components/work-unit-async-storage.external": {
    status: "supported",
    detail: "request-scoped AsyncLocalStorage for App Router server components",
  },
  "next/dist/client/components/request-async-storage.external": {
    status: "supported",
    detail: "request-scoped AsyncLocalStorage (legacy path alias)",
  },
  "next/dist/client/components/request-async-storage": {
    status: "supported",
    detail: "request-scoped AsyncLocalStorage (legacy path alias)",
  },
  "next/dist/client/components/navigation": {
    status: "supported",
    detail: "internal navigation module; re-exports next/navigation",
  },
  "next/root-params": {
    status: "supported",
    detail:
      "root param getters generated from the root layout's dynamic segments; TypeScript types come from the next package",
  },
  "next/dist/server/request/root-params": {
    status: "supported",
    detail: "getRootParam()",
  },
  "next/dist/server/config-shared": {
    status: "supported",
    detail: "shared config utilities; re-exports next/dist/shared/lib/utils",
  },
};

// ── Config support map ─────────────────────────────────────────────────────

const ADAPTER_PATH_DETAIL =
  "ignored; Next.js Deployment Adapters don't run under vinext (modifyConfig and onBuildComplete are never called). Deploy with vinext's Cloudflare Workers, standalone output or Nitro targets";

const CONFIG_SUPPORT: Record<string, { status: Status; detail?: string }> = {
  basePath: { status: "supported" },
  trailingSlash: { status: "supported" },
  redirects: { status: "supported" },
  rewrites: { status: "supported" },
  headers: { status: "supported" },
  i18n: { status: "supported", detail: "path-prefix routing; domain routing for Pages Router" },
  env: { status: "supported" },
  images: {
    status: "partial",
    detail:
      "remotePatterns, deviceSizes/imageSizes, qualities, localPatterns (production only) and SVG/CSP options honoured; resizing needs an optimizer via vinext({ images: { optimizer } }), images are served as-is otherwise; loader/loaderFile are ignored",
  },
  allowedDevOrigins: { status: "supported", detail: "dev server cross-origin allowlist" },
  output: {
    status: "supported",
    detail: "'export' mode and 'standalone' output (dist/standalone/server.js)",
  },
  transpilePackages: {
    status: "supported",
    detail:
      "listed packages are bundled instead of externalized on the server, and their next/dynamic() calls get SSR preload links",
  },
  serverExternalPackages: {
    status: "supported",
    detail:
      "externalized on the Node.js server; Cloudflare Workers and Nitro builds bundle them, since there are no node_modules at runtime",
  },
  pageExtensions: { status: "supported" },
  assetPrefix: { status: "supported" },
  sassOptions: { status: "supported" },
  generateBuildId: { status: "supported" },
  deploymentId: { status: "supported" },
  crossOrigin: { status: "supported" },
  expireTime: { status: "supported" },
  htmlLimitedBots: { status: "supported" },
  cacheMaxMemorySize: { status: "supported" },
  reactMaxHeadersLength: { status: "supported" },
  "typescript.tsconfigPath": { status: "supported" },
  turbopack: {
    status: "partial",
    detail: "resolveAlias and resolveExtensions are honoured; rules (loaders) are ignored",
  },
  instrumentationClientInject: { status: "supported" },
  webpack: {
    status: "partial",
    detail:
      "resolve.alias, resolve.extensions and MDX loader options are carried over; other webpack loaders and plugins are ignored — migrate them to Vite plugins",
  },
  cacheHandler: {
    status: "unsupported",
    detail: "ignored; configure cache adapters with vinext({ cache }) in vite.config",
  },
  cacheHandlers: {
    status: "unsupported",
    detail: "ignored; configure cache adapters with vinext({ cache }) in vite.config",
  },
  adapterPath: { status: "unsupported", detail: ADAPTER_PATH_DETAIL },
  "experimental.adapterPath": {
    status: "unsupported",
    detail: `legacy alias of adapterPath; ${ADAPTER_PATH_DETAIL}`,
  },
  cacheLife: { status: "supported" },
  "experimental.cacheLife": {
    status: "supported",
    detail: "legacy alias of cacheLife",
  },
  skipTrailingSlashRedirect: { status: "supported" },
  "experimental.skipTrailingSlashRedirect": {
    status: "supported",
    detail: "legacy alias of skipTrailingSlashRedirect",
  },
  reactCompiler: {
    status: "partial",
    detail: "ignored; enable the React Compiler with vinext({ react: { compiler: true } })",
  },
  "experimental.reactCompiler": {
    status: "partial",
    detail: "ignored; enable the React Compiler with vinext({ react: { compiler: true } })",
  },
  modularizeImports: {
    status: "partial",
    detail:
      "ignored, so imports resolve unoptimized; experimental.optimizePackageImports is supported",
  },
  typedRoutes: {
    status: "partial",
    detail: "typed Link hrefs are not generated; vinext typegen provides PageProps/LayoutProps",
  },
  "compiler.define": { status: "supported" },
  "compiler.defineServer": { status: "supported" },
  "experimental.serverComponentsExternalPackages": {
    status: "supported",
    detail: "legacy alias of serverExternalPackages",
  },
  "experimental.turbo": {
    status: "partial",
    detail:
      "legacy alias of turbopack; resolveAlias and resolveExtensions are honoured, rules (loaders) are ignored",
  },
  "experimental.staleTimes": { status: "supported" },
  "experimental.scrollRestoration": { status: "supported" },
  "experimental.globalNotFound": { status: "supported" },
  "experimental.clientTraceMetadata": { status: "supported" },
  "experimental.useLightningcss": { status: "supported" },
  "experimental.lightningCssFeatures": { status: "supported" },
  "experimental.turbopackUseBuiltinBabel": { status: "supported" },
  "experimental.disableOptimizedLoading": { status: "supported" },
  "experimental.gestureTransition": { status: "supported" },
  "experimental.appNavFailHandling": { status: "supported" },
  "experimental.rootParams": {
    status: "supported",
    detail: "no longer needed; root params are always available",
  },
  "compiler.removeConsole": {
    status: "supported",
    detail: "console calls are stripped from client bundles only",
  },
  "compiler.styledComponents": {
    status: "partial",
    detail:
      "SWC transform not applied; styled-components still work at runtime, without displayName or css prop support",
  },
  "compiler.emotion": {
    status: "partial",
    detail:
      "SWC transform not applied; @emotion/react still works at runtime, but component selectors need the transform",
  },
  "compiler.relay": {
    status: "unsupported",
    detail: "Relay graphql tag transform is not applied",
  },
  "experimental.optimizePackageImports": {
    status: "supported",
    detail: "barrel imports rewritten to direct imports",
  },
  enablePrerenderSourceMaps: {
    status: "supported",
    detail: "sourcemap-resolved stack traces during prerender",
  },
  cacheComponents: {
    status: "partial",
    detail: "experimental support; behavior is incomplete",
  },
  "experimental.cacheComponents": {
    status: "partial",
    detail: "legacy alias of cacheComponents; experimental support, behavior is incomplete",
  },
  "experimental.ppr": {
    status: "unsupported",
    detail: "removed in Next.js 16 and ignored; use cacheComponents",
  },
  "experimental.dynamicIO": {
    status: "unsupported",
    detail: "renamed to cacheComponents in Next.js 16 and ignored; use cacheComponents",
  },
  "experimental.typedRoutes": {
    status: "partial",
    detail: "typed Link hrefs are not generated; vinext typegen provides PageProps/LayoutProps",
  },
  "experimental.serverActions": {
    status: "supported",
    detail: "bodySizeLimit and allowedOrigins are enforced",
  },
  "experimental.allowedRevalidateHeaderKeys": {
    status: "supported",
    detail: "forwards explicitly allowed request headers during Pages Router revalidation",
  },
  "experimental.prefetchInlining": {
    status: "partial",
    detail:
      "config recognized; Link prefetch preserves pending/dedup semantics, but vinext does not implement per-segment cache storage",
  },
  "experimental.outputHashSalt": {
    status: "supported",
    detail: "salt mixed into output content hashes for cache-busting",
  },
  "experimental.swcEnvOptions": {
    status: "unsupported",
    detail:
      "not applicable; vinext uses Vite instead of SWC. A Vite-compatible polyfill solution may be explored in the future.",
  },
  "experimental.appShells": {
    status: "partial",
    detail:
      "config recognized and validated; the flag is forwarded to client bundles via process.env.__NEXT_APP_SHELLS for feature gating, but actual App Shell prefetching behavior requires the segment-cache architecture which vinext does not yet implement (issue #1614)",
  },
  "experimental.inlineCss": {
    status: "supported",
    detail:
      "App Router production HTML inlines stylesheet links as <style> in <head>; next/font CSS is merged into the first inline style",
  },
  "experimental.varyParams": {
    status: "partial",
    detail: "config recognized; vinext does not implement root-param-aware cache keying",
  },
  "experimental.optimisticRouting": {
    status: "partial",
    detail: "config recognized; vinext does not implement optimistic client navigation",
  },
  "experimental.cachedNavigations": {
    status: "partial",
    detail: "config recognized; vinext does not implement navigation result caching",
  },
  "experimental.middlewarePrefetch": {
    status: "unsupported",
    detail: "deprecated alias of experimental.proxyPrefetch; ignored",
  },
  "experimental.proxyPrefetch": {
    status: "unsupported",
    detail: "not recognized; use of this option is ignored",
  },
  "experimental.middlewareClientMaxBodySize": {
    status: "unsupported",
    detail: "deprecated alias of experimental.proxyClientMaxBodySize; ignored",
  },
  "experimental.proxyClientMaxBodySize": {
    status: "unsupported",
    detail: "not recognized; use of this option is ignored",
  },
  "experimental.externalMiddlewareRewritesResolve": {
    status: "unsupported",
    detail: "deprecated alias of experimental.externalProxyRewritesResolve; ignored",
  },
  "experimental.externalProxyRewritesResolve": {
    status: "unsupported",
    detail: "not recognized; use of this option is ignored",
  },
  "experimental.instrumentationHook": {
    status: "supported",
    detail: "no longer needed; instrumentation.ts is loaded automatically",
  },
  skipMiddlewareUrlNormalize: {
    status: "partial",
    detail: "preserves raw Pages Router _next/data URLs passed to middleware",
  },
  skipProxyUrlNormalize: {
    status: "partial",
    detail: "preserves raw Pages Router _next/data URLs passed to proxy",
  },
  "i18n.domains": {
    status: "partial",
    detail: "supported for Pages Router; App Router unchanged",
  },
  reactStrictMode: {
    status: "partial",
    detail:
      "enforced for the Pages Router (client root wrapped in <React.StrictMode> when true); App Router is not yet wrapped (Next.js defaults App Router strict mode on)",
  },
  poweredByHeader: {
    status: "supported",
    detail: "vinext never sends an X-Powered-By header",
  },
};

// ── Library support map ────────────────────────────────────────────────────

const LIBRARY_SUPPORT: Record<string, { status: Status; detail?: string }> = {
  "next-themes": { status: "supported" },
  nuqs: { status: "supported" },
  "next-view-transitions": { status: "supported" },
  "@vercel/analytics": {
    status: "supported",
    detail: "renders client-side; by default events are only collected when deployed on Vercel",
  },
  "next-intl": {
    status: "supported",
    detail:
      "createNextIntlPlugin is only optional with the request config at (src/)i18n/request.*; its experimental extract option doesn't work (it needs a webpack/Turbopack loader)",
  },
  "@clerk/nextjs": {
    status: "supported",
    detail:
      "clerkMiddleware, auth()/auth.protect in Server Components, ClerkProvider and client hooks work",
  },
  "@auth/nextjs": {
    status: "unsupported",
    detail: "relies on Next.js internal auth handlers; consider migrating to better-auth",
  },
  "next-auth": {
    status: "unsupported",
    detail:
      "relies on Next.js API route internals; consider migrating to better-auth (see https://authjs.dev/getting-started/migrate-to-better-auth)",
  },
  "better-auth": {
    status: "supported",
    detail: "uses only public next/* APIs (headers, cookies, NextRequest/NextResponse)",
  },
  "@sentry/nextjs": {
    status: "partial",
    detail:
      "standard instrumentation.ts + withSentryConfig setup works; webpack/Turbopack plugin build features (source map upload, auto-instrumentation, component annotation) don't run",
  },
  "@t3-oss/env-nextjs": { status: "supported" },
  tailwindcss: { status: "supported" },
  "styled-components": { status: "supported", detail: "SSR via useServerInsertedHTML" },
  "@emotion/react": { status: "supported", detail: "SSR via useServerInsertedHTML" },
  "lucide-react": { status: "supported" },
  "framer-motion": { status: "supported" },
  "@radix-ui/react-dialog": { status: "supported" },
  "shadcn-ui": { status: "supported" },
  zod: { status: "supported" },
  "react-hook-form": { status: "supported" },
  prisma: {
    status: "supported",
    detail:
      "works on Cloudflare Workers with driver adapters (D1, Hyperdrive) or Prisma Accelerate",
  },
  drizzle: { status: "supported", detail: "works with D1 on Cloudflare Workers" },
};

// ── Scanning functions ─────────────────────────────────────────────────────

const IGNORED_DIRECTORIES = new Set(["node_modules", ".next", "dist", ".git"]);
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs"];

type GitignoreRule = { dir: string; matcher: Ignore };

function readGitignoreRule(dir: string): GitignoreRule | undefined {
  const gitignore = path.join(dir, ".gitignore");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(gitignore);
  } catch {
    // No .gitignore in this directory.
    return;
  }
  if (!stat.isFile()) return;
  return {
    dir,
    matcher: ignore({ ignorecase: false }).add(fs.readFileSync(gitignore, "utf-8")),
  };
}

function ancestorGitignoreRules(root: string, dir: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  let current = root;
  for (const segment of path.relative(root, dir).split("/")) {
    const rule = readGitignoreRule(current);
    if (rule) rules.push(rule);
    current = path.join(current, segment);
    if (isGitignored(current, true, rules)) break;
  }
  return rules;
}

function isGitignored(fullPath: string, isDirectory: boolean, rules: GitignoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    const relative = path.relative(rule.dir, fullPath) + (isDirectory ? "/" : "");
    const result = rule.matcher.test(relative);
    if (result.ignored) ignored = true;
    else if (result.unignored) ignored = false;
  }
  return ignored;
}

/**
 * Recursively find all source files in a directory.
 */
function findSourceFiles(
  dir: string,
  extensions = SOURCE_EXTENSIONS,
  inherited: GitignoreRule[] = [],
): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;

  const localRule = readGitignoreRule(dir);
  const rules = localRule ? [...inherited, localRule] : inherited;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) continue;
    if (isGitignored(fullPath, entry.isDirectory(), rules)) continue;
    if (entry.isDirectory()) {
      results.push(...findSourceFiles(fullPath, extensions, rules));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Find files that can contribute to the application compatibility surface.
 * Test modules and test-runner configuration are executed by their own runners
 * rather than bundled into the vinext application, so reporting their imports
 * or CJS globals as migration blockers produces false positives.
 */
function isRuntimeSourceFile(file: string): boolean {
  const basename = path.basename(file);
  const isTestRunnerConfig = /^(?:jest|playwright|vitest)\.config\.[cm]?[jt]sx?$/.test(basename);
  return !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(basename) && !isTestRunnerConfig;
}

function findRuntimeSourceFiles(root: string): string[] {
  return findSourceFiles(root).filter(isRuntimeSourceFile);
}

function isIdentStart(c: string): boolean {
  return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c === "$";
}

function isIdentChar(c: string): boolean {
  return (
    (c >= "a" && c <= "z") ||
    (c >= "A" && c <= "Z") ||
    (c >= "0" && c <= "9") ||
    c === "_" ||
    c === "$"
  );
}

// The CJS globals we flag, so the identifier-match check has no magic offsets.
const CJS_GLOBALS = new Set(["__dirname", "__filename"]);

// Keywords after which a `/` begins a regex literal rather than a division operator.
// Anything else that ends an expression (identifier, number, `)`, `]`, string,
// template, regex) is a "value" and makes `/` division.
const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "do",
  "else",
  "yield",
  "await",
  "case",
  "throw",
]);

/**
 * Report whether `content` makes a free use of the CommonJS globals `__dirname` or
 * `__filename` in real code — i.e. not inside a string literal, comment, regex
 * literal, or plain template literal. Identifiers inside a template expression
 * (`` `${__dirname}` ``) DO count, since that is real code.
 *
 * This is a hand-written single-pass scanner rather than a regex on purpose. The
 * previous implementation used an alternation regex whose string-body sub-pattern
 * `(?:[^"\\]|\\.)*` is a star over an alternation group; V8 cannot compile that into
 * a tight loop, so it pushes one backtrack frame per character and overflows the
 * regex stack ("Maximum call stack size exceeded") on very large files — e.g. a
 * multi-megabyte minified bundle or a long/unterminated string literal. This scanner
 * runs in O(n) time and O(template-nesting) stack, so it cannot blow up on large input.
 *
 * It is a lexer-grade scanner, not a parser: it tracks just enough state (string /
 * template / comment / regex contexts, and whether a `/` is in expression position)
 * to avoid mistaking quotes inside one context for the start of another. Where the
 * division-vs-regex distinction is ambiguous it biases toward division, because a
 * misread division is usually harmless (it never consumes a following identifier)
 * whereas a misread regex would swallow the rest of the line and could hide a later
 * __dirname.
 *
 * Known limitation: telling a value-position regex literal apart from division after
 * a `}` needs real parser context (was the `}` a block or an object?). We bias to
 * division, so a regex used in value position — e.g. a statement-start regex after a
 * block `}`, like `function f(){} /'/.test(x)` — is read as division; if its body
 * contains an unpaired quote/backtick, that quote opens a string that can mask a
 * __dirname *on the same line*. This is rare in hand-written source, the multi-line
 * case is unaffected (string scanning stops at the newline), and the check is only
 * advisory — so we accept it rather than pull in a full parser.
 */
export function hasFreeCjsGlobal(content: string): boolean {
  const n = content.length;
  // Context stack. A "code" frame can be the top level or the body of a `${ … }`
  // template expression (isExpr); its `depth` counts nested `{ }` so we know which
  // `}` closes the expression. `prevType` tracks whether a `/` here starts a regex
  // literal ("op") or is division ("value"). A "template" frame is inside backticks.
  type Frame = {
    kind: "code" | "template";
    depth: number;
    isExpr: boolean;
    prevType: "value" | "op";
  };
  const stack: Frame[] = [{ kind: "code", depth: 0, isExpr: false, prevType: "op" }];
  let i = 0;
  while (i < n) {
    const top = stack[stack.length - 1];
    const ch = content[i];

    if (top.kind === "template") {
      if (ch === "\\") {
        i += 2; // escape — skip the next char
        continue;
      }
      if (ch === "`") {
        stack.pop();
        // The template literal we just closed is a value in its enclosing code.
        const outer = stack[stack.length - 1];
        if (outer) outer.prevType = "value";
        i++;
        continue;
      }
      if (ch === "$" && content[i + 1] === "{") {
        stack.push({ kind: "code", depth: 0, isExpr: true, prevType: "op" });
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    // ── code context ──
    if (ch === "/" && content[i + 1] === "/") {
      i += 2;
      while (i < n && content[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && content[i + 1] === "*") {
      i += 2;
      while (i < n && !(content[i] === "*" && content[i + 1] === "/")) i++;
      i += 2; // consume the closing */
      continue;
    }
    if (ch === "/") {
      if (top.prevType === "op") {
        // Regex literal. Skip its body, honouring escapes and `[…]` char classes
        // (a `/` inside a class does not terminate the literal), then any flags.
        i++;
        let inClass = false;
        while (i < n) {
          const c = content[i];
          if (c === "\\") {
            i += 2;
            continue;
          }
          if (c === "\n") break; // regex literals cannot span lines — bail out
          if (c === "[") inClass = true;
          else if (c === "]") inClass = false;
          else if (c === "/" && !inClass) {
            i++;
            break;
          }
          i++;
        }
        while (i < n && isIdentChar(content[i])) i++; // flags
        top.prevType = "value";
        continue;
      }
      top.prevType = "op"; // division operator
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      // Plain string literal. A `\` escapes the next char (so a line-continuation
      // `\<newline>` is consumed); an unescaped newline ends the scan, bounding the
      // damage from a stray/unterminated quote.
      i++;
      while (i < n) {
        const c = content[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === ch || c === "\n") break;
        i++;
      }
      i++; // consume closing quote (or the newline / EOF stopping char)
      top.prevType = "value";
      continue;
    }
    if (ch === "`") {
      stack.push({ kind: "template", depth: 0, isExpr: false, prevType: "op" });
      i++;
      continue;
    }
    if (ch === "{") {
      top.depth++;
      top.prevType = "op";
      i++;
      continue;
    }
    if (ch === "}") {
      if (top.isExpr && top.depth === 0) {
        stack.pop(); // close the ${ … } and return to the template
      } else {
        if (top.depth > 0) top.depth--;
        // Treat `}` as value-producing so a following `/` is division (the common
        // `{ … } / x` object-literal case). A block `}` followed by a regex is rarer,
        // and misreading that regex as division is harmless here — division never
        // consumes a following identifier, so it cannot hide a later __dirname.
        top.prevType = "value";
      }
      i++;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentChar(content[i])) i++;
      const ident = content.slice(start, i);
      if (CJS_GLOBALS.has(ident)) return true;
      top.prevType = REGEX_PRECEDING_KEYWORDS.has(ident) ? "op" : "value";
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      i++;
      while (i < n && (isIdentChar(content[i]) || content[i] === ".")) i++;
      top.prevType = "value";
      continue;
    }
    // `++` / `--` does not change expression position: postfix (after a value) keeps
    // the value, prefix (after an operator) keeps the operator. So consume it as a
    // unit and leave prevType alone — otherwise `i++ / 2` would misread the division
    // as a regex literal and swallow the rest of the line.
    if ((ch === "+" && content[i + 1] === "+") || (ch === "-" && content[i + 1] === "-")) {
      i += 2;
      continue;
    }
    // Other punctuation. `)` and `]` close a value (so `/` after them is division);
    // every other operator/punctuator leaves `/` in regex position. Whitespace does
    // not change the preceding-token type.
    if (ch === ")" || ch === "]") {
      top.prevType = "value";
    } else if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      top.prevType = "op";
    }
    i++;
  }
  return false;
}

/**
 * Scan source files for `import ... from 'next/...'` statements.
 */
export function scanImports(root: string): CheckItem[] {
  const files = findRuntimeSourceFiles(root);
  const importUsage = new Map<string, string[]>();

  const importRegex = /(?:import\s+(?:[\w{},\s*]+\s+from\s+)?|require\s*\()['"]([^'"]+)['"]\)?/g;
  // Skip `import type` and `import { type ... }` — they're erased at compile time
  const typeOnlyImportRegex = /import\s+type\s+/;

  for (const file of files) {
    const content = fs.readFileSync(file, "utf-8");
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      const mod = match[1];
      // Skip type-only imports (no runtime effect)
      const lineStart = content.lastIndexOf("\n", match.index) + 1;
      const line = content.slice(lineStart, match.index + match[0].length);
      if (typeOnlyImportRegex.test(line)) continue;
      // Only track next/* imports and server-only/client-only
      if (
        mod.startsWith("next/") ||
        mod === "next" ||
        mod === "server-only" ||
        mod === "client-only"
      ) {
        // Normalize: next/font/google -> next/font/google
        const normalized = mod === "next" ? "next" : mod;
        if (!importUsage.has(normalized)) importUsage.set(normalized, []);
        const relFile = path.relative(root, file);
        const usedInFiles = importUsage.get(normalized) ?? [];
        if (!usedInFiles.includes(relFile)) {
          usedInFiles.push(relFile);
        }
      }
    }
  }

  const items: CheckItem[] = [];
  for (const [mod, usedFiles] of importUsage) {
    const support =
      IMPORT_SUPPORT[
        mod.startsWith("next/") && mod.endsWith(".js") ? mod.replace(/\.js$/, "") : mod
      ];
    if (support) {
      items.push({
        name: mod,
        status: support.status,
        detail: support.detail,
        files: usedFiles,
      });
    } else {
      items.push({
        name: mod,
        status: "unsupported",
        detail: "not recognized by vinext",
        files: usedFiles,
      });
    }
  }

  // Sort: unsupported first, then partial, then supported
  items.sort(compareByStatus);

  return items;
}

/** Option keys found on the exported config object. */
type ConfigKeys = {
  /** Top-level property names, e.g. `webpack`, `experimental`, `i18n`. */
  top: Set<string>;
  /** For each object-valued property, its child key names (for `parent.child`). */
  nested: Map<string, Set<string>>;
  /**
   * `pageExtensions`, when set to an array of string literals that every phase
   * branch agrees on.
   */
  pageExtensions?: string[];
  /**
   * Whether `pageExtensions` can't be read statically (not all literals, maybe
   * set by an unresolved spread) or differs between phase branches.
   */
  pageExtensionsUnresolved?: boolean;
  /**
   * Whether `experimental.turbopackUseBuiltinBabel` is certainly the literal
   * `false`, read through plain objects only.
   */
  builtinBabelDisabled?: boolean;
};

/** The property key name of an object property, or null for spreads/computed keys. */
function propertyKeyName(prop: ESTree.ObjectExpression["properties"][number]): string | null {
  if (prop.type !== "Property" || prop.computed) return null;
  const { key } = prop;
  if (key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return null;
}

/**
 * Parse a next.config file and collect the option keys off its exported config
 * object — top-level keys plus, for each object-valued property, its child keys
 * (used for dot-notation options like `experimental.ppr`).
 *
 * Uses Vite's bundled oxc parser instead of scanning text, so
 * comments, string values, and other non-key mentions of an option name are
 * never mistaken for a real config option. Returns empty sets if the file cannot
 * be parsed — the check is advisory, so a parse failure simply reports nothing.
 */
function collectConfigKeys(source: string): ConfigKeys {
  const top = new Set<string>();
  const nested = new Map<string, Set<string>>();
  let pageExtensions: string[] | undefined;

  let program: ESTree.Program;
  try {
    // Parse as TS (a superset of JS) so `.ts` configs with type annotations,
    // `as`, and `satisfies` parse the same as `.js`/`.mjs`.
    program = parseProgram(source, { lang: "ts" });
  } catch {
    return { top, nested };
  }

  // Index top-level variable declarations so a config assigned to a variable and
  // exported later (`const config = {…}; export default config`) can be resolved.
  const vars = new Map<string, ESTree.Expression>();
  for (const node of program.body) {
    if (node.type !== "VariableDeclaration") continue;
    for (const decl of node.declarations) {
      if (decl.id.type === "Identifier" && decl.init) vars.set(decl.id.name, decl.init);
    }
  }

  // Collect the arguments of every `return` reachable from a function body
  // without crossing into a nested function. Descends through the control-flow
  // statements a config might branch on (if/else, switch, try) so the
  // multi-phase `next/constants` form — where each `phase` branch returns a
  // different object — contributes all of its branches, not just the first.
  function collectReturnArgs(
    stmt: ESTree.Statement | null | undefined,
    out: ESTree.Expression[],
  ): void {
    if (!stmt) return;
    if (stmt.type === "ReturnStatement") {
      if (stmt.argument) out.push(stmt.argument);
    } else if (stmt.type === "BlockStatement") {
      for (const s of stmt.body) collectReturnArgs(s, out);
    } else if (stmt.type === "IfStatement") {
      collectReturnArgs(stmt.consequent, out);
      collectReturnArgs(stmt.alternate, out);
    } else if (stmt.type === "SwitchStatement") {
      for (const c of stmt.cases) for (const s of c.consequent) collectReturnArgs(s, out);
    } else if (stmt.type === "TryStatement") {
      collectReturnArgs(stmt.block, out);
      if (stmt.handler) collectReturnArgs(stmt.handler.body, out);
      collectReturnArgs(stmt.finalizer, out);
    }
    // Other statements (loops, expressions, nested function/class decls) are not
    // followed — a config object is not produced from them in practice.
  }

  // Resolve an expression to the object literals it can denote, unwrapping
  // variable refs, wrapper calls (`withMDX(config)`, `defineConfig({…})`), TS
  // `as`/`satisfies`, parentheses, conditional branches, and function-form
  // configs (`(phase) => ({…})` / `function(phase){ return {…} }` /
  // `export default function(phase){ return {…} }`). Returns multiple objects
  // when a function or ternary can return different configs per branch (the
  // multi-phase form), so their keys can be merged. Depth-bounded against cycles.
  function resolveObjects(
    node: ESTree.Expression | ESTree.SpreadElement | ESTree.Function | null | undefined,
    depth = 0,
  ): ESTree.ObjectExpression[] {
    if (!node || depth > 10) return [];
    if (node.type === "ObjectExpression") return [node];
    if (node.type === "Identifier") return resolveObjects(vars.get(node.name), depth + 1);
    if (node.type === "CallExpression") {
      // A wrapper like `withMDX(config)` / `defineConfig({…})` — use the first
      // argument that resolves to an object.
      for (const arg of node.arguments) {
        const objs = resolveObjects(arg, depth + 1);
        if (objs.length) return objs;
      }
      return [];
    }
    if (node.type === "ConditionalExpression") {
      // `phase === X ? {…} : {…}` — both branches are possible configs.
      return [
        ...resolveObjects(node.consequent, depth + 1),
        ...resolveObjects(node.alternate, depth + 1),
      ];
    }
    if (
      node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionExpression" ||
      // `export default function (phase) { return {…} }` parses as a
      // FunctionDeclaration, unlike the `module.exports = function (…) {…}`
      // (FunctionExpression) and arrow forms.
      node.type === "FunctionDeclaration"
    ) {
      // Function-form config. A concise arrow body is the expression itself; a
      // block body contributes every reachable `return`'s object.
      const body = node.body;
      if (!body) return [];
      if (body.type !== "BlockStatement") return resolveObjects(body, depth + 1);
      const returns: ESTree.Expression[] = [];
      collectReturnArgs(body, returns);
      return returns.flatMap((arg) => resolveObjects(arg, depth + 1));
    }
    if (
      node.type === "TSAsExpression" ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "ParenthesizedExpression"
    ) {
      return resolveObjects(node.expression, depth + 1);
    }
    return [];
  }

  // Resolve a static array of string literals (through variable refs, TS
  // `as`/`satisfies` and parentheses). Returns undefined unless every element
  // is a string literal, so a partly dynamic list is never half-read.
  function resolveStringArray(
    node: ESTree.Expression | null | undefined,
    depth = 0,
  ): string[] | undefined {
    if (!node || depth > 10) return undefined;
    if (node.type === "Identifier") return resolveStringArray(vars.get(node.name), depth + 1);
    if (
      node.type === "TSAsExpression" ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "ParenthesizedExpression"
    ) {
      return resolveStringArray(node.expression, depth + 1);
    }
    if (node.type !== "ArrayExpression") return undefined;
    const values: string[] = [];
    for (const el of node.elements) {
      if (el?.type !== "Literal" || typeof el.value !== "string") return undefined;
      values.push(el.value);
    }
    return values;
  }

  // Find the exported config object(s): `export default <expr>` or
  // `module.exports = <expr>`.
  let configObjs: ESTree.ObjectExpression[] = [];
  let exported: ESTree.Node | null = null;
  for (const node of program.body) {
    if (node.type === "ExportDefaultDeclaration") {
      exported = node.declaration;
      configObjs = resolveObjects(node.declaration as ESTree.Expression | ESTree.Function);
    } else if (
      node.type === "ExpressionStatement" &&
      node.expression.type === "AssignmentExpression"
    ) {
      const { left, right } = node.expression;
      const isModuleExports =
        left.type === "MemberExpression" &&
        !left.computed &&
        left.object.type === "Identifier" &&
        left.object.name === "module" &&
        left.property.type === "Identifier" &&
        left.property.name === "exports";
      if (isModuleExports) {
        exported = right;
        configObjs = resolveObjects(right);
      }
    }
    if (configObjs.length) break;
  }

  // Merge keys across all candidate config objects (multi-phase branches).
  // A branch without a readable `pageExtensions` uses the defaults.
  const branchExtensions: (string[] | undefined)[] = [];
  // Expand spreads of statically known objects (`{ ...shared, … }`) in place,
  // so later properties still win.
  const expandSpreads = (
    obj: ESTree.ObjectExpression,
    depth = 0,
  ): ESTree.ObjectExpression["properties"] =>
    obj.properties.flatMap((prop) => {
      if (prop.type !== "SpreadElement" || depth > 10) return [prop];
      const spread = resolveObjects(prop.argument);
      return spread.length === 1 ? expandSpreads(spread[0], depth + 1) : [prop];
    });
  let pageExtensionsUnresolved = false;
  for (const configObj of configObjs) {
    let branchExts: string[] | undefined;
    let branchUnresolved = false;
    // Within one object a later property replaces an earlier one (including
    // one from a spread), so child keys are tracked per branch, then merged.
    const branchNested = new Map<string, Set<string>>();
    for (const prop of expandSpreads(configObj)) {
      // An unresolved spread may set or override `pageExtensions`.
      if (prop.type === "SpreadElement") {
        branchExts = undefined;
        branchUnresolved = true;
      }
      const name = propertyKeyName(prop);
      if (!name) continue;
      top.add(name);
      // `prop` is a non-spread Property here (propertyKeyName returned a name).
      const value = (prop as ESTree.ObjectProperty).value;
      if (name === "pageExtensions") {
        branchExts = resolveStringArray(value);
        branchUnresolved = branchExts === undefined;
      }
      branchNested.delete(name);
      const childObjs = resolveObjects(value);
      if (!childObjs.length) continue;
      const children = new Set<string>();
      for (const childObj of childObjs) {
        for (const childProp of childObj.properties) {
          const childName = propertyKeyName(childProp);
          if (childName) children.add(childName);
        }
      }
      branchNested.set(name, children);
    }
    for (const [name, children] of branchNested) {
      nested.set(name, new Set([...(nested.get(name) ?? []), ...children]));
    }
    branchExtensions.push(branchExts);
    if (branchUnresolved) pageExtensionsUnresolved = true;
  }
  if (!pageExtensionsUnresolved && branchExtensions.some(Boolean)) {
    const sets = branchExtensions.map((e) => normalizePageExtensions(e));
    if (new Set(sets.map((set) => set.join(","))).size === 1) pageExtensions = sets[0];
    else pageExtensionsUnresolved = true;
  }

  // `experimental.turbopackUseBuiltinBabel` counts as off only when it is
  // certainly the literal `false`. Only plain objects are read, through
  // variables, `as`/`satisfies`, parentheses and spreads of such objects: a
  // wrapper call, a conditional, a function config, an unresolved spread or a
  // binding written to after its declaration leaves it unknown.
  const mutated = collectMutatedBindings(program);
  function exactObject(
    node: ESTree.Node | null | undefined,
    depth = 0,
  ): ESTree.ObjectExpression | null {
    const value = unwrapExpression(node);
    if (!value || depth > 10) return null;
    if (value.type === "ObjectExpression") return value;
    if (value.type === "Identifier") {
      return mutated.has(value.name) ? null : exactObject(vars.get(value.name), depth + 1);
    }
    return null;
  }
  // The value `key` ends with: undefined when it isn't set, null when unknown.
  function finalValue(
    obj: ESTree.ObjectExpression,
    key: string,
    depth = 0,
  ): ESTree.Node | null | undefined {
    let value: ESTree.Node | null | undefined;
    for (const prop of obj.properties) {
      if (prop.type === "SpreadElement") {
        const spread = depth < 10 ? exactObject(prop.argument) : null;
        const spreadValue = spread ? finalValue(spread, key, depth + 1) : null;
        if (spreadValue !== undefined) value = spreadValue;
      } else if (prop.computed) {
        value = null;
      } else if (propertyKeyName(prop) === key) {
        value = prop.value;
      }
    }
    return value;
  }
  const configObj = exactObject(exported);
  const experimental = configObj ? exactObject(finalValue(configObj, "experimental")) : null;
  const babelSwitch = experimental
    ? unwrapExpression(finalValue(experimental, "turbopackUseBuiltinBabel"))
    : null;
  const builtinBabelDisabled = babelSwitch?.type === "Literal" && babelSwitch.value === false;

  return { top, nested, pageExtensions, pageExtensionsUnresolved, builtinBabelDisabled };
}

function findNextConfigPath(root: string): string | null {
  // Mirror the Next.js-compatible set in shims/constants.ts. Accepts both
  // `.ts`/`.mts` (Next.js-recognized) and `.cjs`/`.cts` (defensive — Next.js
  // does not, but if a user has them we should still scan and report).
  const configFiles = [
    "next.config.ts",
    "next.config.mts",
    "next.config.mjs",
    "next.config.js",
    "next.config.cjs",
  ];
  for (const f of configFiles) {
    const p = path.join(root, f);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function readViteConfigSource(root: string): string | null {
  const viteConfigPath = findViteConfigPath(root);
  return viteConfigPath ? fs.readFileSync(viteConfigPath, "utf-8") : null;
}

/**
 * Whether `rel` is a next.config the loader provides `__dirname`/`__filename`
 * for: TypeScript configs get them injected, and `.cjs` or CommonJS `.js`
 * configs are loaded with `require`. An ESM `.js` config gets neither.
 */
function isNextConfigWithCjsGlobals(rel: string, content: string): boolean {
  if (/^next\.config\.(?:ts|mts|cjs)$/.test(rel)) return true;
  if (rel !== "next.config.js") return false;
  try {
    return !parseProgram(content).body.some(
      (node) => node.type === "ImportDeclaration" || node.type.startsWith("Export"),
    );
  } catch {
    return false;
  }
}

/**
 * Whether a PostCSS config exports an object literal with only a `plugins` key,
 * directly or via a variable — the shape vinext's string-plugin resolver keeps
 * intact (it replaces the config with `{ plugins }`).
 */
/**
 * Top-level bindings modified after their declaration (`config.parser = …`,
 * `config.experimental.x = …`, `Object.assign(config, …)`), whose initializer
 * isn't the value they end with.
 */
function collectMutatedBindings(program: ESTree.Program): Set<string> {
  const mutated = new Set<string>();
  for (const node of program.body) {
    if (node.type !== "ExpressionStatement") continue;
    const expr = node.expression;
    if (expr.type === "AssignmentExpression" && expr.left.type === "MemberExpression") {
      let target: ESTree.Node = expr.left;
      while (target.type === "MemberExpression") target = target.object;
      if (target.type === "Identifier") mutated.add(target.name);
    } else if (
      expr.type === "CallExpression" &&
      expr.callee.type === "MemberExpression" &&
      expr.callee.object.type === "Identifier" &&
      expr.callee.object.name === "Object" &&
      expr.callee.property.type === "Identifier" &&
      ["assign", "defineProperty", "defineProperties"].includes(expr.callee.property.name) &&
      expr.arguments[0]?.type === "Identifier"
    ) {
      mutated.add(expr.arguments[0].name);
    }
  }
  return mutated;
}

function exportsPostcssPluginsOnlyObject(content: string): boolean {
  let program: ESTree.Program;
  try {
    program = parseProgram(content, { lang: "ts" });
  } catch {
    return false;
  }
  const vars = new Map<string, ESTree.Expression>();
  const mutated = collectMutatedBindings(program);
  let exported: ESTree.Expression | undefined;
  for (const node of program.body) {
    if (node.type === "VariableDeclaration") {
      for (const decl of node.declarations) {
        if (decl.id.type === "Identifier" && decl.init) vars.set(decl.id.name, decl.init);
      }
    } else if (node.type === "ExportDefaultDeclaration") {
      if (!node.declaration.type.endsWith("Declaration")) {
        exported = node.declaration as ESTree.Expression;
      }
    } else if (
      node.type === "ExpressionStatement" &&
      node.expression.type === "AssignmentExpression" &&
      node.expression.left.type === "MemberExpression" &&
      node.expression.left.object.type === "Identifier" &&
      node.expression.left.object.name === "module" &&
      node.expression.left.property.type === "Identifier" &&
      node.expression.left.property.name === "exports"
    ) {
      exported = node.expression.right;
    }
  }
  if (exported === undefined) return false;
  let value = unwrapExpression(exported) as ESTree.Expression | null;
  if (value?.type === "Identifier") {
    if (mutated.has(value.name)) return false;
    value = unwrapExpression(vars.get(value.name)) as ESTree.Expression | null;
  }
  return (
    value?.type === "ObjectExpression" &&
    value.properties.every((prop) => propertyKeyName(prop) === "plugins")
  );
}

/**
 * The dotted `pageExtensions` vinext resolves route conventions with, and
 * whether the configured value is unresolved (then vinext's defaults are used).
 */
function readPageExtensions(root: string): { exts: string[]; unresolved: boolean } {
  const configPath = findNextConfigPath(root);
  const keys = configPath ? collectConfigKeys(fs.readFileSync(configPath, "utf-8")) : undefined;
  return {
    exts: normalizePageExtensions(keys?.pageExtensions).map((ext) => `.${ext}`),
    unresolved: keys?.pageExtensionsUnresolved ?? false,
  };
}

/**
 * Analyze next.config.js/mjs/ts for supported and unsupported options.
 */
export function analyzeConfig(root: string): CheckItem[] {
  // Next.js reads NEXT_ADAPTER_PATH as the default for `adapterPath`, with or
  // without a config file (config-shared.ts defaultConfig).
  const envItems: CheckItem[] = process.env.NEXT_ADAPTER_PATH
    ? [
        {
          name: "NEXT_ADAPTER_PATH",
          status: "unsupported",
          detail: `environment variable is set (the default for adapterPath); ${ADAPTER_PATH_DETAIL}`,
        },
      ]
    : [];

  const configPath = findNextConfigPath(root);
  if (!configPath) {
    return [
      ...envItems,
      {
        name: "next.config",
        status: "supported",
        detail: "no config file found (defaults are fine)",
      },
    ];
  }

  // Parse the config to an AST and read the option keys off the exported config
  // object. This is exact: a mention of an option name in a comment or string
  // value is not a property key, so it is never reported.
  const present = collectConfigKeys(fs.readFileSync(configPath, "utf-8"));
  const items: CheckItem[] = [...envItems];

  // Top-level options: any CONFIG_SUPPORT key without a dot that is present
  // on the config object.
  for (const [key, support] of Object.entries(CONFIG_SUPPORT)) {
    if (!key.includes(".") && present.top.has(key)) items.push({ name: key, ...support });
  }

  // Nested (dot-notation) options: the child must be a key inside its parent
  // object (e.g. `experimental.ppr`), as resolved from the parsed AST.
  for (const key of Object.keys(CONFIG_SUPPORT)) {
    if (!key.includes(".")) continue;
    const dot = key.indexOf(".");
    if (present.nested.get(key.slice(0, dot))?.has(key.slice(dot + 1))) {
      items.push({ name: key, ...CONFIG_SUPPORT[key]! });
    }
  }

  // Sort: unsupported first
  items.sort(compareByStatus);

  return items;
}

/**
 * Check package.json dependencies for known libraries.
 */
export function checkLibraries(root: string): CheckItem[] {
  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) return [];

  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
  const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
  const items: CheckItem[] = [];

  for (const [lib, support] of Object.entries(LIBRARY_SUPPORT)) {
    if (allDeps[lib]) {
      items.push({
        name: lib,
        status: support.status,
        detail: support.detail,
      });
    }
  }

  // Sort: unsupported first
  items.sort(compareByStatus);

  return items;
}

/**
 * Check file conventions (pages, app directory, middleware, etc.)
 */
export function checkConventions(root: string): CheckItem[] {
  const items: CheckItem[] = [];
  // Route conventions resolve against `pageExtensions` (which may add e.g.
  // `.mdx` or compound `page.tsx`), so scan those alongside source files.
  // An inline `vinext({ nextConfig })` replaces next.config.* on disk; it isn't
  // evaluated here, so vinext's default extensions are used.
  const viteConfigSource = readViteConfigSource(root);
  const setsInlineNextConfig = viteConfigSource !== null && /\bnextConfig\b/.test(viteConfigSource);
  const pageExtensionsRead = readPageExtensions(root);
  const pageExts = setsInlineNextConfig
    ? normalizePageExtensions(undefined).map((ext) => `.${ext}`)
    : pageExtensionsRead.exts;
  const pageExtensionsUnresolved = !setsInlineNextConfig && pageExtensionsRead.unresolved;
  // With the real extensions unknown, a proxy/middleware conflict can't be claimed.
  const pageExtensionsUncertain = setsInlineNextConfig || pageExtensionsUnresolved;
  const scanExts = [...new Set([...SOURCE_EXTENSIONS, ...pageExts])];
  const sourceFiles = findSourceFiles(root, scanExts);
  // The project scan doesn't follow symlinks, so rescan a route directory
  // reached through one (the directory itself or a symlinked src/).
  const realRoot = fs.realpathSync(root);
  const isThroughSymlink = (dir: string) =>
    fs.realpathSync(dir) !== path.join(realRoot, path.relative(root, dir));
  const routeFiles = (dir: string) => {
    const files = sourceFiles.filter((file) => file.startsWith(`${dir}/`));
    if (files.length || !isThroughSymlink(dir)) return files;
    const rules = ancestorGitignoreRules(root, dir);
    if (isGitignored(dir, true, rules)) return [];
    return findSourceFiles(dir, scanExts, rules);
  };
  // Like the route scanners (`skipsDeclarationFiles`), TypeScript declaration
  // files are not pages when `ts` is a page extension.
  const isPageFile = (file: string) =>
    !isSkippedDeclarationFile(file, pageExts) && pageExts.some((ext) => file.endsWith(ext));

  // Like the plugin's auto-detection, look for app/ and pages/ in a single base
  // directory: the root when either is there, else src/. proxy/middleware live
  // in src/ when that is the base, else the root.
  const srcDir = path.join(root, "src");
  const usesSrcDir =
    findDir(root, "app", "pages") === null && findDir(root, "src/app", "src/pages") !== null;
  const baseDir = usesSrcDir ? srcDir : root;
  const pagesDir = findDir(baseDir, "pages");
  const appDirPath = findDir(baseDir, "app");
  const conventionPrefix = usesSrcDir ? "src/" : "";
  const conventionDir = usesSrcDir ? srcDir : root;
  const proxyFile = findConventionFile(conventionDir, "proxy", pageExts);
  const middlewareFile = findConventionFile(conventionDir, "middleware", pageExts);

  // vinext() options in the Vite config can change which directories are used
  // (appDir, disableAppRouter, an inline nextConfig). They aren't evaluated
  // here, so note that the layout below assumes vinext's defaults.
  const routingNotes: string[] = [];
  const customizesRouting =
    viteConfigSource !== null &&
    /\b(?:appDir|disableAppRouter|nextConfig)\b/.test(viteConfigSource);
  if (customizesRouting) {
    routingNotes.push(
      "vite.config passes vinext() routing options (appDir / disableAppRouter / nextConfig), which this check doesn't evaluate — detected with vinext's defaults",
    );
  }
  if (pageExtensionsUnresolved) {
    routingNotes.push(
      "pageExtensions in next.config can't be read statically or differs between phases — files counted with vinext's default extensions",
    );
  }
  const routingDetail = routingNotes.length ? routingNotes.join("; ") : undefined;

  // Only flag an ignored src/ directory when vinext's defaults apply.
  if (!customizesRouting && !usesSrcDir) {
    for (const dir of ["app", "pages"]) {
      if (findDir(root, dir) === null && findDir(root, `src/${dir}`) !== null) {
        items.push({
          name: `src/${dir}/ is ignored`,
          status: "unsupported",
          detail: `vinext looks for app/ and pages/ in one directory (the project root here) — move src/${dir}/ to ${dir}/`,
        });
      }
    }
  }

  if (pagesDir !== null) {
    items.push({
      name: `Pages Router (${path.relative(root, pagesDir)}/)`,
      status: "supported",
      ...(routingDetail && { detail: routingDetail }),
    });

    // Count pages the way the Pages Router scans them: directories named `api`,
    // `_app`, `_document` or `_error` are skipped at any depth, and the
    // `_app`/`_document`/`_error` files are only special at the pages root.
    // API routes are the files under `pages/api/`.
    const reserved = new Set(["_app", "_document", "_error"]);
    const pageFiles = routeFiles(pagesDir)
      .filter(isPageFile)
      .map((f) => path.relative(pagesDir, f));
    // Like the Pages Router, strip the longest matching page extension.
    const stripPageExt = (file: string) => {
      const ext = pageExts
        .filter((e) => file.endsWith(e))
        .reduce((a, b) => (b.length > a.length ? b : a), "");
      return file.slice(0, file.length - ext.length);
    };
    const isCustom = (name: string) => pageFiles.some((f) => stripPageExt(f) === name);
    const apiRoutes = pageFiles.filter((f) => f.startsWith("api/"));
    const pages = pageFiles.filter((f) => {
      const segments = f.split("/");
      const basename = segments.pop() ?? "";
      if (segments.some((dir) => dir === "api" || reserved.has(dir))) return false;
      return segments.length > 0 || !reserved.has(stripPageExt(basename));
    });
    items.push({ name: `${pages.length} page(s)`, status: "supported" });
    if (apiRoutes.length) {
      items.push({ name: `${apiRoutes.length} API route(s)`, status: "supported" });
    }

    // Check for _app, _document
    if (isCustom("_app")) {
      items.push({ name: "Custom _app", status: "supported" });
    }
    if (isCustom("_document")) {
      items.push({ name: "Custom _document", status: "supported" });
    }
  }

  if (appDirPath !== null) {
    items.push({
      name: `App Router (${path.relative(root, appDirPath)}/)`,
      status: "supported",
      ...(routingDetail && { detail: routingDetail }),
    });

    const appFiles = routeFiles(appDirPath).map((f) => path.relative(appDirPath, f));
    const pages = appFiles.filter((f) => isAppRouterFile(f, "page", pageExts));
    const layouts = appFiles.filter((f) => isAppRouterFile(f, "layout", pageExts));
    const routes = appFiles.filter((f) => isAppRouterFile(f, "route", pageExts));
    const loadings = appFiles.filter((f) => isAppRouterFile(f, "loading", pageExts));
    const errors = appFiles.filter((f) => isAppRouterFile(f, "error", pageExts));
    const notFounds = appFiles.filter((f) => isAppRouterFile(f, "not-found", pageExts));

    items.push({ name: `${pages.length} page(s)`, status: "supported" });
    if (layouts.length) items.push({ name: `${layouts.length} layout(s)`, status: "supported" });
    if (routes.length)
      items.push({ name: `${routes.length} route handler(s)`, status: "supported" });
    if (loadings.length)
      items.push({ name: `${loadings.length} loading boundary(ies)`, status: "supported" });
    if (errors.length)
      items.push({ name: `${errors.length} error boundary(ies)`, status: "supported" });
    if (notFounds.length)
      items.push({ name: `${notFounds.length} not-found page(s)`, status: "supported" });
  }

  if (proxyFile && middlewareFile && !pageExtensionsUncertain) {
    items.push({
      name: `Both ${conventionPrefix}${middlewareFile} and ${conventionPrefix}${proxyFile}`,
      status: "unsupported",
      detail: `only one is allowed — keep ${conventionPrefix}${proxyFile} and remove ${conventionPrefix}${middlewareFile}`,
    });
  } else if (proxyFile) {
    items.push({ name: `${conventionPrefix}${proxyFile} (Next.js 16)`, status: "supported" });
  } else if (middlewareFile) {
    items.push({
      name: `${conventionPrefix}${middlewareFile} (deprecated in Next.js 16)`,
      status: "supported",
    });
  }

  if (pagesDir === null && appDirPath === null) {
    items.push({
      name: "No pages/ or app/ directory found",
      status: "unsupported",
      detail: ["vinext requires a pages/ or app/ directory", ...routingNotes].join("; "),
    });
  }

  // Scan all source files once for per-file checks:
  //   - ViewTransition import from react
  //   - free uses of __dirname / __filename (CJS globals, not available in ESM)
  //
  // For __dirname/__filename we use hasFreeCjsGlobal(), a single-pass scanner that
  // skips string literals, template literals, and comments before testing for the
  // identifier, so tokens inside those contexts are never matched. TypeScript and
  // CommonJS next.config files are skipped: the config loader provides these globals.
  const runtimeSourceFiles = sourceFiles.filter(
    (file) => isRuntimeSourceFile(file) && SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext)),
  );
  const viewTransitionRegex = /import\s+\{[^}]*\bViewTransition\b[^}]*\}\s+from\s+['"]react['"]/;
  const viewTransitionFiles: string[] = [];
  const cjsGlobalFiles: string[] = [];
  for (const file of runtimeSourceFiles) {
    const content = fs.readFileSync(file, "utf-8");
    const rel = path.relative(root, file);

    if (viewTransitionRegex.test(content)) {
      viewTransitionFiles.push(rel);
    }

    if (hasFreeCjsGlobal(content) && !isNextConfigWithCjsGlobals(rel, content)) {
      cjsGlobalFiles.push(rel);
    }
  }
  // Emit items for the combined scan results
  if (viewTransitionFiles.length > 0) {
    items.push({
      name: "ViewTransition (React canary API)",
      status: "partial",
      detail: "vinext auto-shims with a passthrough fallback, view transitions won't animate",
      files: viewTransitionFiles,
    });
  }

  // Check PostCSS config for string-form plugins, in the order vinext loads them
  for (const configFile of POSTCSS_CONFIG_FILES) {
    const configPath = path.join(root, configFile);
    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, "utf-8");
      // Detect string-form plugins where the first array element is a bare string
      // literal: `plugins: ["..."]` or `plugins: ['...']` (as opposed to the
      // require()/import() form, which starts with an identifier, not a quote).
      //
      // The quote is anchored directly to the opening `[` (only whitespace between)
      // rather than scanning the array for a closing `]`. The previous form,
      // /plugins\s*:\s*\[[\s\S]*?(['"][^'"]+['"])[\s\S]*?\]/, had two lazy `[\s\S]*?`
      // quantifiers around a capture group; on a large config without a closing `]`
      // it backtracked quadratically, hanging the process and overflowing the regex
      // stack. This anchored form is linear-time and matches the same string-form
      // configs. It intentionally diverges from the old regex on the require()-form
      // (`plugins: [require("x")]`): the old pattern matched it as a false positive,
      // this one correctly skips it since the first element is an identifier, not a
      // quote. (It also won't see a string preceded by a `/* comment */`, which is
      // not worth handling.)
      const stringPluginRegex = /plugins\s*:\s*\[\s*['"]/;
      // vinext resolves string plugins by replacing the config with `{ plugins }`,
      // so only a plugins-only object config works fully; a function export is
      // left to Vite, and other options (parser, syntax, map) are dropped.
      if (stringPluginRegex.test(content)) {
        items.push(
          !exportsPostcssPluginsOnlyObject(content)
            ? {
                name: `PostCSS string-form plugins (${configFile})`,
                status: "partial",
                detail:
                  "vinext resolves string-form plugins only in a config that exports a plain { plugins } object — function exports aren't resolved and other options are dropped",
              }
            : {
                name: `PostCSS string-form plugins (${configFile})`,
                status: "supported",
                detail: "string-form PostCSS plugins are resolved automatically by vinext",
              },
        );
      }
      break; // Only check the first config file found
    }
  }

  const babelConfigFile = findBabelConfigFile(root);
  const nextConfigPath = babelConfigFile ? findNextConfigPath(root) : null;
  // An inline `vinext({ nextConfig })` replaces next.config.* on disk, and
  // isn't evaluated here.
  const builtinBabelDisabled =
    !setsInlineNextConfig &&
    nextConfigPath !== null &&
    collectConfigKeys(fs.readFileSync(nextConfigPath, "utf-8")).builtinBabelDisabled === true;
  if (babelConfigFile && builtinBabelDisabled) {
    items.push({
      name: `Babel config (${path.basename(babelConfigFile)})`,
      status: "supported",
      detail: "ignored, as experimental.turbopackUseBuiltinBabel is false",
    });
  } else if (babelConfigFile && /\.[cm]js$/.test(babelConfigFile)) {
    items.push({
      name: `Babel config (${path.basename(babelConfigFile)})`,
      status: "unsupported",
      detail:
        "the Next.js Babel loader does not support .mjs or .cjs config files; rename it to .babelrc.js, babel.config.js or a JSON config",
    });
  } else if (babelConfigFile) {
    items.push({
      name: `Babel config (${path.basename(babelConfigFile)})`,
      status: "supported",
      detail:
        "runs over your app's own files before Vite's transforms, as with Turbopack; install @babel/core, or set experimental.turbopackUseBuiltinBabel: false to ignore it",
    });
  }

  if (cjsGlobalFiles.length > 0) {
    items.push({
      name: "__dirname / __filename (CommonJS globals)",
      status: "unsupported",
      detail:
        "vinext only defines them in server code, where they point at the built output rather than your source tree; they are undefined in client bundles and ESM next.config files — use import.meta.dirname / import.meta.filename or fileURLToPath(import.meta.url)",
      files: cjsGlobalFiles,
    });
  }

  return items;
}

/**
 * Run the full compatibility check.
 */
export function runCheck(root: string): CheckResult {
  const imports = scanImports(root);
  const config = analyzeConfig(root);
  const libraries = checkLibraries(root);
  const conventions = checkConventions(root);

  const allItems = [...imports, ...config, ...libraries, ...conventions];
  const supported = allItems.filter((i) => i.status === "supported").length;
  const partial = allItems.filter((i) => i.status === "partial").length;
  const unsupported = allItems.filter((i) => i.status === "unsupported").length;
  const total = allItems.length;
  // Score: supported = 1, partial = 0.5, unsupported = 0
  const score = total > 0 ? Math.round(((supported + partial * 0.5) / total) * 100) : 100;

  return {
    imports,
    config,
    libraries,
    conventions,
    hasAppDir: findDir(root, "app", "src/app") !== null,
    summary: { supported, partial, unsupported, total, score },
  };
}

/**
 * Format the check result as a colored terminal report.
 */
export function formatReport(result: CheckResult, opts?: { calledFromInit?: boolean }): string {
  const lines: string[] = [];
  const hasAppRouter = result.hasAppDir === true;
  const statusIcon = (s: Status) =>
    s === "supported"
      ? "\x1b[32m✓\x1b[0m"
      : s === "partial"
        ? "\x1b[33m~\x1b[0m"
        : "\x1b[31m✗\x1b[0m";

  lines.push("");
  lines.push("  \x1b[1mvinext compatibility report\x1b[0m");
  lines.push("  " + "=".repeat(40));
  lines.push("");

  // Imports
  if (result.imports.length > 0) {
    const importSupported = result.imports.filter((i) => i.status === "supported").length;
    lines.push(
      `  \x1b[1mImports\x1b[0m: ${importSupported}/${result.imports.length} fully supported`,
    );
    for (const item of result.imports) {
      const suffix = item.detail ? ` \x1b[90m— ${item.detail}\x1b[0m` : "";
      const fileCount = item.files
        ? ` \x1b[90m(${item.files.length} file${item.files.length === 1 ? "" : "s"})\x1b[0m`
        : "";
      lines.push(`    ${statusIcon(item.status)}  ${item.name}${fileCount}${suffix}`);
    }
    lines.push("");
  }

  // Config
  if (result.config.length > 0) {
    const configSupported = result.config.filter((i) => i.status === "supported").length;
    lines.push(
      `  \x1b[1mConfig\x1b[0m: ${configSupported}/${result.config.length} options supported`,
    );
    for (const item of result.config) {
      const suffix = item.detail ? ` \x1b[90m— ${item.detail}\x1b[0m` : "";
      lines.push(`    ${statusIcon(item.status)}  ${item.name}${suffix}`);
    }
    lines.push("");
  }

  // Libraries
  if (result.libraries.length > 0) {
    const libSupported = result.libraries.filter((i) => i.status === "supported").length;
    lines.push(`  \x1b[1mLibraries\x1b[0m: ${libSupported}/${result.libraries.length} compatible`);
    for (const item of result.libraries) {
      const suffix = item.detail ? ` \x1b[90m— ${item.detail}\x1b[0m` : "";
      lines.push(`    ${statusIcon(item.status)}  ${item.name}${suffix}`);
    }
    lines.push("");
  }

  // Conventions
  if (result.conventions.length > 0) {
    lines.push(`  \x1b[1mProject structure\x1b[0m:`);
    for (const item of result.conventions) {
      const suffix = item.detail ? ` \x1b[90m— ${item.detail}\x1b[0m` : "";
      lines.push(`    ${statusIcon(item.status)}  ${item.name}${suffix}`);
    }
    lines.push("");
  }

  // Summary
  const { score, supported, partial, unsupported } = result.summary;
  const scoreColor = score >= 90 ? "\x1b[32m" : score >= 70 ? "\x1b[33m" : "\x1b[31m";
  lines.push("  " + "-".repeat(40));
  lines.push(
    `  \x1b[1mOverall\x1b[0m: ${scoreColor}${score}% compatible\x1b[0m (${supported} supported, ${partial} partial, ${unsupported} issues)`,
  );

  if (unsupported > 0) {
    lines.push("");
    lines.push("  \x1b[1mIssues to address:\x1b[0m");
    const allItems = [
      ...result.imports,
      ...result.config,
      ...result.libraries,
      ...result.conventions,
    ];
    for (const item of allItems) {
      if (item.status === "unsupported") {
        lines.push(`    \x1b[31m✗\x1b[0m  ${item.name}${item.detail ? ` — ${item.detail}` : ""}`);
        if (item.files && item.files.length > 0) {
          for (const f of item.files) {
            lines.push(`       \x1b[90m${f}\x1b[0m`);
          }
        }
      }
    }
  }

  if (result.summary.partial > 0) {
    lines.push("");
    lines.push("  \x1b[1mPartial support (may need attention):\x1b[0m");
    const allItems = [
      ...result.imports,
      ...result.config,
      ...result.libraries,
      ...result.conventions,
    ];
    for (const item of allItems) {
      if (item.status === "partial") {
        lines.push(`    \x1b[33m~\x1b[0m  ${item.name}${item.detail ? ` — ${item.detail}` : ""}`);
        for (const f of item.files ?? []) {
          lines.push(`       \x1b[90m${f}\x1b[0m`);
        }
      }
    }
  }

  // Actionable next steps (skip when called from init — it prints its own summary)
  if (!opts?.calledFromInit) {
    lines.push("");
    lines.push("  \x1b[1mRecommended next steps:\x1b[0m");
    lines.push(`    Run \x1b[36mvinext init\x1b[0m to set up your project automatically`);
    lines.push("");
    lines.push("  Or manually:");
    lines.push(`    1. Add \x1b[36m"type": "module"\x1b[0m to package.json`);
    lines.push(
      `    2. Install: \x1b[36m${detectPackageManager(process.cwd())} vinext vite @vitejs/plugin-react${hasAppRouter ? " @vitejs/plugin-rsc react-server-dom-webpack" : ""}\x1b[0m`,
    );
    lines.push(`    3. Create vite.config.ts with \x1b[36mplugins: [vinext()]\x1b[0m`);
    lines.push(`    4. Run: \x1b[36mnpx vite dev\x1b[0m`);
  }

  lines.push("");
  return lines.join("\n");
}
