/**
 * Shared prerender runner used by both `vite build` (cli.ts) and
 * `vinext-cloudflare deploy --prerender-all` (deploy.ts).
 *
 * `runPrerender` handles route scanning, dynamic imports, progress reporting,
 * and result summarisation.
 *
 * Output files (HTML/RSC payloads) are written to
 * `dist/server/prerendered-routes/` for non-export builds, co-located with
 * server artifacts and away from the static assets directory. On Cloudflare
 * Workers, `not_found_handling: "none"` means every request hits the worker
 * first, so files in `dist/client/` are never auto-served for page requests.
 * For `output: 'export'` builds the caller controls `outDir` via
 * `static-export.ts`, which passes `dist/client/` directly.
 *
 * Hybrid projects (both `app/` and `pages/` directories) are handled by
 * running both prerender phases and merging results into a single
 * `dist/server/vinext-prerender.json` manifest.
 */

import path from "pathslash";
import fs from "node:fs";
import type { PrerenderResult, PrerenderRouteResult } from "./prerender.js";
import type { PagesBuildInfo } from "../server/pages-build-info.js";
import { VINEXT_PRERENDER_SECRET_HEADER } from "../server/headers.js";
import {
  fetchPagesBuildInfo,
  prerenderApp,
  prerenderPages,
  writePrerenderIndex,
  readPrerenderSecret,
} from "./prerender.js";
import { loadNextConfig, resolveNextConfig } from "../config/next-config.js";
import { pagesRouter, apiRouter } from "../routing/pages-router.js";
import { appRouter } from "../routing/app-router.js";
import { scanMetadataFiles } from "../server/metadata-routes.js";
import { findDir } from "../utils/project.js";
import { loadMdxEsmReader, pageExtensionsIncludeMdx } from "../utils/mdx-scan.js";
import { injectPregeneratedConcretePaths } from "./inject-pregenerated-paths.js";
import { rememberCurrentServerEntryImportMtime } from "../server/prod-server.js";
import { startPrerenderProdServer, type PrerenderProdServer } from "./prerender-server-pool.js";
import { enterPrerenderPhase } from "./prerender-phase.js";
import { assertNoStaticExportInterceptionRoutes } from "./interception-static-export.js";
import { PHASE_PRODUCTION_BUILD } from "vinext/shims/constants";
import { resolveBuiltPagesEntryPath, resolveBuiltRscEntryPath } from "./server-entry.js";
import { VINEXT_CLIENT_ENTRY_MANIFEST } from "../utils/client-entry-manifest.js";
import type { VinextRouteRootConfig } from "../config/prerender.js";
import { registerPrerenderCloudflareLoader } from "./prerender-cloudflare-loader.js";

// ─── Progress UI ──────────────────────────────────────────────────────────────

/**
 * Live progress reporter for the prerender phase.
 *
 * Writes a single updating line to stderr using \r so it doesn't interleave
 * with Vite's stdout output. Automatically clears on finish().
 */
class PrerenderProgress {
  private isTTY = process.stderr.isTTY;
  private lastLineLen = 0;

  update(completed: number, total: number, route: string, router: "app" | "pages"): void {
    if (!this.isTTY) return;
    const pct = total > 0 ? Math.floor((completed / total) * 100) : 0;
    const bar = `[${"█".repeat(Math.floor(pct / 5))}${" ".repeat(20 - Math.floor(pct / 5))}]`;
    // Truncate long route names to keep the line under ~80 chars
    const maxRoute = 40;
    const routeLabel = route.length > maxRoute ? "…" + route.slice(-(maxRoute - 1)) : route;
    const line = `Prerendering ${router} routes... ${bar} ${String(completed).padStart(String(total).length)}/${total} ${routeLabel}`;
    // Pad to overwrite previous line, then carriage-return (no newline)
    const padded = line.padEnd(this.lastLineLen);
    this.lastLineLen = line.length;
    process.stderr.write(`\r${padded}`);
  }

  finish(rendered: number, skipped: number, errors: number): void {
    if (this.isTTY) {
      // Clear the progress line
      process.stderr.write(`\r${" ".repeat(this.lastLineLen)}\r`);
    }
    const errorPart = errors > 0 ? `, ${errors} error${errors !== 1 ? "s" : ""}` : "";
    console.log(`  Prerendered ${rendered} routes (${skipped} skipped${errorPart}).`);
  }
}

function readBuiltBuildId(serverDir: string): string | null {
  try {
    const buildId = fs.readFileSync(path.join(serverDir, "BUILD_ID"), "utf-8").trim();
    return buildId.length > 0 ? buildId : null;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

// ─── Shared runner ────────────────────────────────────────────────────────────

export type RunPrerenderOptions = {
  /** Project root directory. */
  root: string;
  /** Fully resolved Next.js config. Loaded from disk when omitted. */
  nextConfig?: import("../config/next-config.js").ResolvedNextConfig;
  /**
   * Override the path to the Pages Router server bundle.
   * Defaults to `<root>/dist/server/entry.js`.
   * Intended for tests that build to a custom outDir.
   */
  pagesBundlePath?: string;
  /**
   * Override the path to the App Router RSC bundle.
   * Defaults to the App handler recorded in the server build manifest, or
   * `<root>/dist/server/index.js` for builds without a manifest.
   * Intended for tests that build to a custom outDir.
   */
  rscBundlePath?: string;
  /** Build output roots captured from the vinext Vite plugin. */
  routeRootConfig?: VinextRouteRootConfig | null;
  /**
   * Maximum number of routes rendered in parallel.
   * Defaults to prerenderApp/prerenderPages internal defaults when omitted.
   */
  concurrency?: number;
  /**
   * The client environment's `publicDir`, whose files the client output keeps
   * under the same paths. Defaults to `<root>/public`; `null` for none.
   */
  publicDir?: string | null;
};

/**
 * Throw if any route is a `fatal` error (a thrown generateStaticParams /
 * getStaticPaths, or a render error). These fail the build in ALL modes —
 * default included — matching `next build`, unlike intentionally-skipped
 * dynamic/SSR routes and non-fatal errors (e.g. transport failures), which
 * only fail under `output: 'export'`. Exported for direct unit testing. Refs
 * cloudflare/vinext#1982
 */
export function assertNoFatalPrerenderRoutes(routes: readonly PrerenderRouteResult[]): void {
  const fatalRoutes = routes.filter(
    (r): r is Extract<PrerenderRouteResult, { status: "error" }> =>
      r.status === "error" && r.fatal === true,
  );
  if (fatalRoutes.length === 0) return;
  const fatalList = fatalRoutes.map((r) => `  ${r.route}: ${r.error}`).join("\n");
  throw new Error(
    `Prerender failed: ${fatalRoutes.length} route${fatalRoutes.length !== 1 ? "s" : ""} errored during static generation.\n${fatalList}`,
  );
}

/**
 * Build metadata in the client output directory that is not part of the site.
 * A file `publicDir` holds at the same path is the app's own and stays, as
 * Next.js copies all of `public/` into the export (and as the build's own
 * `.vite/` cleanup keeps `public/.vite/`, cloudflare/vinext#4697).
 */
function isClientBuildMetadata(relativePath: string, publicDir: string | null): boolean {
  if (relativePath === ".vite") return false;
  const isMetadataPath =
    relativePath.startsWith(".vite/") ||
    relativePath === VINEXT_CLIENT_ENTRY_MANIFEST ||
    relativePath === ".assetsignore";
  if (!isMetadataPath) return false;
  return !publicDir || !fs.existsSync(path.join(publicDir, relativePath));
}

/**
 * With `output: "export"`, a custom `distDir` names the export destination,
 * like Next.js' `hasCustomExportOutput()` (packages/next/src/export/utils.ts):
 * the build itself still writes to its intermediate directory (`.next` there,
 * `dist/` here), and the finished site is copied to `distDir`. The default
 * `.next` keeps vinext's export in the client output directory.
 *
 * The destination is replaced, like Next.js clearing its export `outDir`, so
 * it must not overlap the project root or the build output it is copied from.
 */
export function copyStaticExportToDistDir(options: {
  root: string;
  exportDir: string;
  buildOutDir: string;
  distDir: string;
  /** See RunPrerenderOptions.publicDir. */
  publicDir?: string | null;
}): void {
  const { root, exportDir, buildOutDir, distDir } = options;
  const publicDir = options.publicDir === undefined ? path.join(root, "public") : options.publicDir;
  if (distDir === ".next") return;
  const destination = path.resolve(root, distDir);
  // Next.js reserves these two as export destinations.
  // Ported from Next.js: packages/next/src/export/index.ts (exportAppImpl)
  for (const reserved of ["public", "static"]) {
    if (destination === path.join(root, reserved)) {
      throw new Error(
        `The '${reserved}' directory is reserved in Next.js and can not be used as the export out directory. https://nextjs.org/docs/messages/can-not-output-to-${reserved}`,
      );
    }
  }
  const overlaps = (a: string, b: string) => {
    const relative = path.relative(a, b);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };
  if (
    overlaps(destination, root) ||
    overlaps(destination, buildOutDir) ||
    overlaps(buildOutDir, destination) ||
    overlaps(exportDir, destination) ||
    // The export source inside the destination (exportDir "site/assets",
    // distDir "site"): rmSync(destination) below would delete the source
    // before cpSync reads it.
    overlaps(destination, exportDir)
  ) {
    throw new Error(
      `distDir "${distDir}" cannot be used as the static export destination: it overlaps the project root or vinext's build output (${path.relative(root, buildOutDir) || "."}/). Choose a separate directory, such as "out".`,
    );
  }
  fs.rmSync(destination, { recursive: true, force: true });
  fs.cpSync(exportDir, destination, {
    recursive: true,
    filter: (source) => !isClientBuildMetadata(path.relative(exportDir, source), publicDir),
  });
  // `.vite/` itself is walked so public files under it are kept; drop it when
  // nothing of the app's ended up there.
  try {
    fs.rmdirSync(path.join(destination, ".vite"));
  } catch {}
}

type PrerenderBundles = {
  buildOutDir: string;
  manifestDir: string;
  configuredRscServerDir: string;
  rscBundlePath: string;
  pagesBundlePath: string;
  clientDir: string;
  serverDir: string;
};

/** Where the built bundles the local prerender server loads live. */
function resolvePrerenderBundles(
  options: Pick<RunPrerenderOptions, "root" | "pagesBundlePath" | "rscBundlePath" | "routeRootConfig">,
): PrerenderBundles {
  const { root } = options;
  // Framework manifests and prerendered routes have one canonical location,
  // independent of where an adapter asks Vite to emit the executable RSC
  // graph: <outDir>/server, where outDir is Vite's `build.outDir` ("dist" by
  // default). Consumers such as cache prewarming read them from there.
  const buildOutDir = path.resolve(root, options.routeRootConfig?.outDir ?? "dist");
  const manifestDir = path.join(buildOutDir, "server");
  const configuredRscServerDir = path.resolve(
    root,
    options.routeRootConfig?.rscOutDir ?? manifestDir,
  );
  const rscBundlePath = options.rscBundlePath ?? resolveBuiltRscEntryPath(configuredRscServerDir);
  const pagesBundlePath =
    options.pagesBundlePath ??
    resolveBuiltPagesEntryPath(
      path.resolve(root, options.routeRootConfig?.ssrOutDir ?? manifestDir),
    );
  // The emitted entry may live below its server root (for example
  // entries/app.js). Keep adjacent build metadata rooted at the configured
  // RSC output while resolving an explicit external entry from its own folder.
  // The client build the local prerender server reads client manifests and
  // stylesheets from. A host can move it out of <outDir>/client: Nitro writes
  // it to its public directory (.output/public).
  const clientDir = path.resolve(
    root,
    options.routeRootConfig?.clientOutDir ?? path.join(buildOutDir, "client"),
  );
  const relativeEntryPath = path.relative(configuredRscServerDir, rscBundlePath);
  const serverDir =
    !relativeEntryPath.startsWith("../") && !path.isAbsolute(relativeEntryPath)
      ? configuredRscServerDir
      : path.dirname(rscBundlePath);
  return {
    buildOutDir,
    manifestDir,
    configuredRscServerDir,
    rscBundlePath,
    pagesBundlePath,
    clientDir,
    serverDir,
  };
}

/**
 * Statically generate routes and return the prerender result.
 */
/**
 * Run the prerender phase using pre-built production bundles.
 *
 * Scans routes, starts a local production server, renders every static/ISR
 * route via HTTP, writes output files to `dist/server/prerendered-routes/`
 * (non-export) or `dist/client/` (export), and prints a progress bar + summary
 * to stderr/stdout. Returns the full PrerenderResult so callers can pass it to
 * printBuildReport.
 *
 * Works for both plain Node and hosted builds by resolving the generated App
 * handler independently of any deployment facade that owns `index.js`.
 *
 * Hybrid projects (both `app/` and `pages/` present) run both prerender
 * phases sharing a single prod server instance. The merged results are written
 * to a single `dist/server/vinext-prerender.json`.
 *
 * If a required production bundle does not exist, an error is thrown directing
 * the user to run `vite build` first.
 */
export async function runPrerender(options: RunPrerenderOptions): Promise<PrerenderResult | null> {
  const { root } = options;

  // Detect directories
  const appDir = findDir(root, "app", "src/app");
  const pagesDir = findDir(root, "pages", "src/pages");

  if (!appDir && !pagesDir) return null;

  // The built Worker graph may import cloudflare:workers even when every page
  // is static (for example the Cloudflare tracing integration). The Node-only
  // prerender phase must not try to load its workerd-native module.
  registerPrerenderCloudflareLoader();

  const {
    buildOutDir,
    manifestDir,
    configuredRscServerDir,
    rscBundlePath,
    pagesBundlePath,
    clientDir,
    serverDir,
  } = resolvePrerenderBundles(options);

  const config = options.nextConfig
    ? { ...options.nextConfig }
    : {
        ...(await resolveNextConfig(await loadNextConfig(root, PHASE_PRODUCTION_BUILD), root)),
      };
  // Prerender must reuse the exact BUILD_ID that `vite build` wrote to disk
  // rather than re-resolving a fresh one. `config.buildId` is consumed when
  // computing prerendered-output identity (prerender.ts), so re-resolving here
  // would produce artifacts keyed to a different buildId than the deployed
  // bundle. Reading it back from the built `BUILD_ID` file keeps prerender
  // output aligned with the bundle it was generated from. (Spreading
  // `loadedConfig` above is required so this assignment does not mutate the
  // shared loaded config.)
  const builtBuildId =
    readBuiltBuildId(manifestDir) ??
    readBuiltBuildId(appDir ? serverDir : path.dirname(pagesBundlePath));
  if (builtBuildId) {
    config.buildId = builtBuildId;
  }
  // Activate export mode when next.config.js sets `output: 'export'`.
  // In export mode, SSR routes and any dynamic routes without static params are
  // build errors rather than silently skipped.
  const mode = config.output === "export" ? "export" : "default";
  // Validate the App Router graph before any server starts or the prerender
  // phase is entered, so an unsupported static export fails cleanly.
  const appRoutes = appDir ? await appRouter(appDir, config.pageExtensions) : null;
  if (mode === "export" && appRoutes) {
    assertNoStaticExportInterceptionRoutes(appRoutes);
  }
  const allRoutes: PrerenderRouteResult[] = [];
  const allOutputFiles: string[] = [];
  let pagesBuildInfo: PrerenderResult["pagesBuildInfo"];

  // One progress bar per phase. Each phase only learns its URL count once
  // it has resolved its static params, so a combined bar would jump back from
  // 100% to ~50% when the Pages phase of a hybrid build starts; a labelled bar
  // per phase only ever moves forward.
  const progress = new PrerenderProgress();

  // Non-export builds write to dist/server/prerendered-routes/ so they are
  // co-located with server artifacts. On Cloudflare Workers the assets binding
  // uses not_found_handling: "none", so every request hits the worker first;
  // files in dist/client/ are never auto-served for page requests and would be
  // inert. Keeping prerendered output out of dist/client/ also prevents ISR
  // routes from being served as stale static files forever (bypassing
  // revalidation) when KV pre-population is added in the future.
  //
  // output: 'export' builds write into the client output directory
  // (dist/client/ unless clientOutDir moves it) alongside the client assets.
  const outDir =
    mode === "export"
      ? path.resolve(
          root,
          options.routeRootConfig?.clientOutDir ?? path.join(buildOutDir, "client"),
        )
      : path.join(manifestDir, "prerendered-routes");

  // For hybrid builds (both app/ and pages/ present), start a single shared
  // prod server and pass it to both phases. This avoids spinning up two servers
  // and ensures both phases render against the same built bundle.
  let sharedProdServer: PrerenderProdServer | null = null;
  let sharedPrerenderSecret: string | undefined;
  // Whether the App Router phase wrote the not-found page to 404.html.
  let appWroteNotFound = false;
  // Match Next's static-worker phase while user modules execute. This wider
  // scope also covers shared-server startup; the nested router helpers restore
  // back to this value and this cleanup restores the ordinary caller phase.
  const restorePrerenderPhase = enterPrerenderPhase();

  try {
    if (appDir && pagesDir) {
      // Hybrid build: start a single shared prod server.
      // The App Router bundle (dist/server/index.js) handles both App Router and
      // Pages Router routes in a hybrid build, so we only need one server.
      sharedProdServer = await startPrerenderProdServer(buildOutDir, {
        rscEntryPath: rscBundlePath,
        serverDir,
        clientDir,
      });

      // Read the prerender secret from vinext-server.json so it can be passed
      // to both prerender phases (pages phase won't have a pagesBundlePath).
      sharedPrerenderSecret = readPrerenderSecret(serverDir);
    }

    // ── App Router phase ──────────────────────────────────────────────────────
    if (appDir && appRoutes) {
      const routes = appRoutes;
      const metadataRoutes = scanMetadataFiles(appDir, config.pageExtensions);

      let appCompleted = 0;
      const result = await prerenderApp({
        mode,
        routes,
        metadataRoutes,
        outDir,
        skipManifest: true,
        config,
        concurrency: options.concurrency,
        rscBundlePath,
        serverDir,
        buildOutDir,
        clientDir,
        // An MDX segment's `instant` decides whether its Cache Components
        // route may block, as the browser entry's instant config reads it.
        readMdxEsm:
          config.cacheComponents === true && pageExtensionsIncludeMdx(config.pageExtensions ?? [])
            ? await loadMdxEsmReader(root)
            : null,
        // For hybrid builds pass the shared prod server via internal field.
        // prerenderApp will use it instead of starting its own.
        ...(sharedProdServer ? { _prodServer: sharedProdServer } : {}),
        onProgress: ({ total, route }) => {
          appCompleted += 1;
          progress.update(appCompleted, total, route, "app");
        },
      });

      allRoutes.push(...result.routes);
      if (result.outputFiles) allOutputFiles.push(...result.outputFiles);
      appWroteNotFound = result.notFoundWritten;
    }

    // ── Pages Router phase ────────────────────────────────────────────────────
    if (pagesDir) {
      const [pageRoutes, apiRoutes] = await Promise.all([
        pagesRouter(pagesDir, config.pageExtensions),
        apiRouter(pagesDir, config.pageExtensions),
      ]);

      let pagesCompleted = 0;
      const result = await prerenderPages({
        mode,
        routes: pageRoutes,
        apiRoutes,
        pagesDir,
        outDir,
        skipManifest: true,
        config,
        concurrency: options.concurrency,
        clientDir,
        // For hybrid builds pass the shared prod server; for single-router builds
        // fall back to the pages bundle path so prerenderPages starts its own.
        ...(sharedProdServer
          ? {
              _prodServer: sharedProdServer,
              _prerenderSecret: sharedPrerenderSecret,
              // Next.js's export writes the App Router's prerendered not-found
              // page to 404.html (moveExportedAppNotFoundTo404 in
              // build/index.ts). The Pages Router's 404 page is kept when the
              // App Router phase wrote none.
              _appWroteNotFound: appWroteNotFound,
            }
          : {
              pagesBundlePath,
            }),
        onProgress: ({ total, route }) => {
          pagesCompleted += 1;
          progress.update(pagesCompleted, total, route, "pages");
        },
      });

      allRoutes.push(...result.routes);
      if (result.outputFiles) allOutputFiles.push(...result.outputFiles);
      pagesBuildInfo = result.pagesBuildInfo;
    }

    // Close the shared server before checking it, so a render worker that
    // exited on its own after the last response still fails the build.
    if (sharedProdServer) {
      await sharedProdServer.close();
      sharedProdServer.assertHealthy();
    }
  } finally {
    try {
      // Close the shared prod server if we started one.
      if (sharedProdServer) await sharedProdServer.close();
    } finally {
      restorePrerenderPhase();
    }
  }

  if (allRoutes.length === 0) {
    progress.finish(0, 0, 0);
    return null;
  }

  // ── Write single merged manifest ──────────────────────────────────────────
  let rendered = 0;
  let skipped = 0;
  let errors = 0;
  for (const r of allRoutes) {
    if (r.status === "rendered") rendered++;
    else if (r.status === "skipped") skipped++;
    else errors++;
  }

  try {
    fs.mkdirSync(manifestDir, { recursive: true });
    writePrerenderIndex(allRoutes, manifestDir, {
      buildId: config.buildId,
      trailingSlash: config.trailingSlash,
    });
  } finally {
    progress.finish(rendered, skipped, errors);
  }

  // In export mode, any error route means the build should fail — the app
  // contains dynamic functionality that cannot be statically exported. When
  // every error is fatal, the fatal check below reports them instead.
  if (mode === "export" && allRoutes.some((r) => r.status === "error" && r.fatal !== true)) {
    const errorRoutes = allRoutes
      .filter((r): r is Extract<typeof r, { status: "error" }> => r.status === "error")
      .map((r) => `  ${r.route}: ${r.error}`)
      .join("\n");
    throw new Error(
      `Static export failed: ${errors} route${errors !== 1 ? "s" : ""} cannot be statically exported.\n${errorRoutes}\n\n` +
        `Remove server-side data fetching (getServerSideProps, force-dynamic, revalidate) from these routes, ` +
        `or remove \`output: "export"\` from next.config.js.`,
    );
  }

  if (mode === "export") {
    copyStaticExportToDistDir({
      root,
      exportDir: outDir,
      buildOutDir,
      distDir: config.distDir,
      publicDir: options.publicDir,
    });
  }

  // A thrown generateStaticParams/getStaticPaths, or a render error, fails the
  // build in the default mode too, matching Next.js — unlike intentionally
  // skipped dynamic/SSR routes. These are flagged `fatal` by
  // prerenderApp/prerenderPages. Refs cloudflare/vinext#1982
  assertNoFatalPrerenderRoutes(allRoutes);

  injectPregeneratedConcretePaths(root, rscBundlePath, manifestDir, [configuredRscServerDir]);
  if (fs.existsSync(rscBundlePath)) {
    rememberCurrentServerEntryImportMtime(rscBundlePath);
  }

  return {
    routes: allRoutes,
    ...(allOutputFiles.length > 0 ? { outputFiles: allOutputFiles } : {}),
    ...(pagesBuildInfo ? { pagesBuildInfo } : {}),
  };
}

/**
 * What the built `_app` and `_error` define, for a build whose prerender
 * phase didn't run. Next.js loads both modules in every build
 * (build/index.ts:2377-2387, 2422-2429), so this starts the same local server
 * the prerender phase uses, asks it, and closes it. Without a custom `_app`
 * or `_error` the answer is known and no server starts.
 *
 * Undefined when the server can't load the bundle or answer; the build report
 * then reads the source, since a report alone shouldn't fail a build the
 * bundle of which already exists.
 */
export async function readBuiltPagesBuildInfo(
  options: Pick<
    RunPrerenderOptions,
    "root" | "nextConfig" | "pagesBundlePath" | "rscBundlePath" | "routeRootConfig"
  >,
): Promise<PagesBuildInfo | undefined> {
  const { root } = options;
  const pagesDir = findDir(root, "pages", "src/pages");
  if (!pagesDir) return undefined;
  const appDir = findDir(root, "app", "src/app");
  const config =
    options.nextConfig ??
    (await resolveNextConfig(await loadNextConfig(root, PHASE_PRODUCTION_BUILD), root));
  const hasSpecialPage = (name: string): boolean =>
    config.pageExtensions.some((extension) =>
      fs.existsSync(path.join(pagesDir, `${name}.${extension}`)),
    );
  if (!hasSpecialPage("_app") && !hasSpecialPage("_error")) {
    return { customAppGetInitialProps: false, nonStaticErrorPage: false };
  }

  const { buildOutDir, rscBundlePath, pagesBundlePath, clientDir, serverDir } =
    resolvePrerenderBundles(options);
  // The same environment the prerender phase loads the bundle in: a Worker
  // graph may import cloudflare:workers, and app code reads NEXT_PHASE.
  registerPrerenderCloudflareLoader();
  const restorePrerenderPhase = enterPrerenderPhase();
  let server: PrerenderProdServer | null = null;
  try {
    // A hybrid build serves the Pages Router from the App Router bundle.
    server = appDir
      ? await startPrerenderProdServer(buildOutDir, {
          rscEntryPath: rscBundlePath,
          serverDir,
          clientDir,
        })
      : await startPrerenderProdServer(path.dirname(path.dirname(pagesBundlePath)), {
          serverDir: path.dirname(pagesBundlePath),
          serverEntryPath: pagesBundlePath,
          clientDir,
        });
    const secret = readPrerenderSecret(appDir ? serverDir : path.dirname(pagesBundlePath));
    return await fetchPagesBuildInfo(
      `http://127.0.0.1:${server.port}`,
      secret ? { [VINEXT_PRERENDER_SECRET_HEADER]: secret } : {},
    );
  } catch (error) {
    console.warn(
      `[vinext] Warning: couldn't load the built _app and _error for the build report (${
        error instanceof Error ? error.message : String(error)
      }). Reading getInitialProps from their source instead.`,
    );
    return undefined;
  } finally {
    try {
      await server?.close();
    } finally {
      restorePrerenderPhase();
    }
  }
}
