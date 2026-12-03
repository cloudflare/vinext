import { existsSync, statSync } from "node:fs";
import path from "pathslash";

export type PublicDirConflictOptions = {
  root: string;
  publicDir: string | null;
  assetsDir: string;
};

export type PublicNextRequestConflictOptions = Pick<
  PublicDirConflictOptions,
  "root" | "publicDir"
> & {
  basePath: string;
  requestUrl: string;
};

const PUBLIC_NEXT_CONFLICT_ERROR =
  "You can not have a '_next' folder inside of your public folder. " +
  "This conflicts with the internal '/_next' route. " +
  "https://nextjs.org/docs/messages/public-next-folder-conflict";

function assertNoPublicNextDir(root: string, publicDir: string | null): void {
  if (!publicDir) return;

  const publicNextDir = path.join(path.resolve(root, publicDir), "_next");
  if (existsSync(publicNextDir)) {
    throw new Error(PUBLIC_NEXT_CONFLICT_ERROR);
  }
}

export function assertNoPublicNextRequestConflict({
  root,
  publicDir,
  basePath,
  requestUrl,
}: PublicNextRequestConflictOptions): void {
  const internalOrigin = "http://vinext.invalid";
  // Concatenate origin-form targets so a leading `//` stays in the pathname
  // instead of being interpreted as a scheme-relative host. Next handles that
  // malformed shape through its repeated-slash redirect before this check.
  const parseTarget = requestUrl.startsWith("/") ? internalOrigin + requestUrl : requestUrl;
  let pathname = new URL(parseTarget, internalOrigin).pathname;
  if (basePath && (pathname === basePath || pathname.startsWith(basePath + "/"))) {
    pathname = pathname.slice(basePath.length) || "/";
  }

  if (pathname.startsWith("/_next")) {
    assertNoPublicNextDir(root, publicDir);
  }
}

export function assertNoPublicDirAssetConflict({
  root,
  publicDir,
  assetsDir,
}: PublicDirConflictOptions): void {
  assertNoPublicNextDir(root, publicDir);
  if (!publicDir || !assetsDir) return;

  const resolvedPublicDir = path.resolve(root, publicDir);

  // Next.js only reserves public/_next because it keeps emitted assets in
  // .next/static. Vinext writes path-prefixed assets into the client output,
  // where Vite also copies public files, so the configured output path must be
  // reserved as well to prevent the same namespace collision.
  const publicAssetsDir = path.resolve(resolvedPublicDir, assetsDir);
  const relativeAssetsDir = path.relative(resolvedPublicDir, publicAssetsDir);

  const isInsidePublicDir =
    relativeAssetsDir !== "" &&
    !relativeAssetsDir.startsWith("../") &&
    !path.isAbsolute(relativeAssetsDir);

  if (isInsidePublicDir && existsSync(publicAssetsDir)) {
    throw new Error(
      `[vinext] The public directory contains a path reserved for build assets: ` +
        `${relativeAssetsDir}`,
    );
  }
}

export type PublicPageConflictOptions = {
  publicDir: string | null;
  pagesDir: string;
  /**
   * Absolute paths of the Pages Router page and API route files, plus any
   * `_app`, `_document` or `_error` file in the pages directory.
   */
  pageFiles: readonly string[];
  /** Strips a configured page extension, returning the input when none matches. */
  stripExtension: (file: string) => string;
};

function pagesRouterPagePath(
  pagesDir: string,
  file: string,
  stripExtension: (f: string) => string,
) {
  const page = `/${stripExtension(path.relative(pagesDir, file))}`;
  if (page === "/index") return "/";
  return page.endsWith("/index") ? page.slice(0, -"/index".length) : page;
}

// Next's fileExists(path, FileType.File) (lib/file-exists.ts): only a missing
// path counts as "not a file"; other filesystem errors fail the build.
function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENAMETOOLONG") return false;
    throw error;
  }
}

// When the pages directory has any page file, including a custom `_app`,
// `_document` or `_error`, a Pages Router build maps these framework pages,
// using Next's defaults when the app has no file for them (createPagesMapping
// in build/route-discovery.ts), so the conflict check covers them too.
const FRAMEWORK_PAGES = ["/_app", "/_error", "/_document"] as const;

/**
 * Next.js fails `next build` when a Pages Router page and a file in `public/`
 * serve the same path, since only one of them can be served
 * (packages/next/src/build/index.ts, "public-dir-conflict-check").
 */
export function assertNoPublicPageConflicts({
  publicDir,
  pagesDir,
  pageFiles,
  stripExtension,
}: PublicPageConflictOptions): void {
  if (!publicDir) return;

  if (pageFiles.length === 0) return;
  // Next's mapping is keyed by page, so a custom `_app` is listed once.
  const pages = new Set<string>([
    ...FRAMEWORK_PAGES,
    ...pageFiles.map((file) => pagesRouterPagePath(pagesDir, file, stripExtension)),
  ]);
  const conflicts: string[] = [];
  for (const page of pages) {
    if (isFile(path.join(publicDir, page === "/" ? "/index" : page))) {
      conflicts.push(page);
    }
  }

  if (conflicts.length > 0) {
    throw new Error(
      `Conflicting public and page file${conflicts.length === 1 ? " was" : "s were"} found. ` +
        `https://nextjs.org/docs/messages/conflicting-public-file-page\n${conflicts.join("\n")}`,
    );
  }
}
