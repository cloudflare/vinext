import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "pathslash";
import type { Logger, Plugin, PluginOption, ResolvedConfig, UserConfig, ViteBuilder } from "vite";
import {
  finalizeCacheAdapterPrerenderOutput,
  hasBuildIdentityResponseHeader,
  hasUncachedRequestRouting,
  hasVerbatimResponseVary,
  isConfiguredCdnResponsePolicyHeader,
  type VinextCacheConfig,
} from "../cache/cache-adapters-virtual.js";
import {
  formatVinextPrerenderLabel,
  resolveVinextPrerenderDecision,
  type ResolvedVinextPrerenderConfig,
  type VinextRouteRootConfig,
} from "../config/prerender.js";
import type { ResolvedNextConfig } from "../config/next-config.js";
import type { PrerenderResult } from "./prerender.js";
import type { PagesBuildInfo } from "../server/pages-build-info.js";
import { flattenPluginOptions } from "../utils/plugin-options.js";
import { resolveVinextPackageRoot } from "../utils/vinext-root.js";
import { cleanBuildOutput, type ProtectedSourceDirs } from "./clean-output.js";
import { formatCompileDuration } from "./duration-to-string.js";
import { assertPagesBuildInfoValid } from "./pages-build-validation.js";
import { PAGES_CLIENT_ASSETS_MODULE } from "./pages-client-assets-module.js";
import { runWithPreviewBuildCredentials } from "./preview-credentials.js";

type ProjectViteApi = Pick<
  typeof import("vite"),
  "createBuilder" | "loadConfigFromFile" | "mergeConfig"
>;

export type BuildLifecycleContext = {
  cacheConfig: VinextCacheConfig | null;
  configNodeEnv?: string;
  createPagesOnlyPlugins: (pagesClientAssetsModule: string | null) => PluginOption[];
  emptyOutDir?: boolean;
  hasAppDir: boolean;
  hasPagesDir: boolean;
  nextConfig: ResolvedNextConfig;
  prerenderAll?: boolean;
  prerenderConfig: ResolvedVinextPrerenderConfig | null;
  prerenderConcurrency?: number;
  prerenderSecret: string;
  /** Source directories the build output may not overlap. */
  protectedDirs?: ProtectedSourceDirs;
  previewBuildCredentials?: Parameters<typeof runWithPreviewBuildCredentials>[1];
  revalidateSecret: string;
  root: string;
  routeRootConfig: VinextRouteRootConfig | null;
  rscBuildIdentity?: string;
  rscCompatibilityId?: string;
  deferPostBuild?: boolean;
  skipHybridPagesBundle?: boolean;
  /**
   * Root server entries (`instrumentation`, `proxy` or `middleware`) that
   * `outputFileTracing*` route keys also match, as Next.js names them.
   */
  traceRootEntries?: string[];
};

export const VINEXT_BUILD_LIFECYCLE_CONFIG = "__vinextBuildLifecycle";

export type BuildLifecycleInvocation = {
  onComplete?: () => void;
};

async function loadProjectViteApi(root: string): Promise<ProjectViteApi> {
  let vitePath: string;
  try {
    const require = createRequire(path.join(root, "package.json"));
    vitePath = require.resolve("vite");
  } catch {
    vitePath = "vite";
  }
  return (await import(
    /* @vite-ignore */ vitePath === "vite" ? vitePath : pathToFileURL(vitePath).href
  )) as ProjectViteApi;
}

function restoreEnvironment(previous: Map<string, string | undefined>): void {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function withEnvironment<T>(
  values: Record<string, string | undefined>,
  callback: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await callback();
  } finally {
    restoreEnvironment(previous);
  }
}

function isInternalBuildPlugin(plugin: Plugin): boolean {
  return (
    plugin.name.startsWith("vinext:") ||
    plugin.name.startsWith("vite:react") ||
    plugin.name === "rsc" ||
    plugin.name.startsWith("rsc:") ||
    plugin.name === "vite-rsc-load-module-dev-proxy" ||
    plugin.name.startsWith("vite-plugin-cloudflare")
  );
}

async function loadHybridUserConfig(
  root: string,
  mode: string,
  configFile: string | undefined,
  configNodeEnv: string | undefined,
): Promise<UserConfig> {
  if (!configFile) return {};
  const vite = await loadProjectViteApi(root);
  const load = () =>
    vite.loadConfigFromFile({ command: "build", mode, isSsrBuild: true }, configFile, root);
  const loaded = configNodeEnv
    ? await withEnvironment({ NODE_ENV: configNodeEnv }, load)
    : await load();
  if (!loaded) return {};
  const plugins = await flattenPluginOptions(loaded.config.plugins);
  return {
    ...loaded.config,
    plugins: plugins
      .filter(
        (plugin): plugin is Plugin =>
          Boolean(plugin) &&
          typeof (plugin as Plugin).name === "string" &&
          !isInternalBuildPlugin(plugin as Plugin),
      )
      // The auxiliary Pages build reuses transform/config hooks, but the
      // top-level builder remains the sole owner of application orchestration.
      .map((plugin) => ({ ...plugin, buildApp: undefined })),
  };
}

/** Root of the build output: Vite's `build.outDir`, "dist" by default. */
function resolveBuildOutDir(context: BuildLifecycleContext): string {
  return path.resolve(context.root, context.routeRootConfig?.outDir ?? "dist");
}

async function buildHybridPagesBundle(
  builder: ViteBuilder,
  context: BuildLifecycleContext,
): Promise<void> {
  const vite = await loadProjectViteApi(context.root);
  const userConfig = await loadHybridUserConfig(
    context.root,
    builder.config.mode,
    builder.config.configFile,
    context.configNodeEnv,
  );
  if (builder.config.logLevel !== "silent") {
    console.log("  Building Pages Router server (hybrid)...");
  }
  const userSsrEnvironment = userConfig.environments?.ssr;
  const { build: _userSsrBuild, ...pagesEnvironment } = userSsrEnvironment ?? {};
  const mergedBuild = vite.mergeConfig(userConfig.build ?? {}, userSsrEnvironment?.build ?? {});
  const userOutput = mergedBuild.rolldownOptions?.output;
  const serverOutDir = path.join(resolveBuildOutDir(context), "server");
  const appAssetsPath = path.resolve(
    context.root,
    builder.environments.rsc?.config.build.outDir ?? serverOutDir,
    PAGES_CLIENT_ASSETS_MODULE,
  );
  const pagesClientAssetsModule = fs.existsSync(appAssetsPath)
    ? fs.readFileSync(appAssetsPath, "utf8")
    : null;
  const pagesBuild = {
    ...mergedBuild,
    outDir: serverOutDir,
    emptyOutDir: false,
    // The primary App build owns the shared server manifest. Emitting another
    // one here would replace its RSC entries with the auxiliary Pages graph.
    manifest: false,
    ssr: "virtual:vinext-server-entry",
    rolldownOptions: {
      ...mergedBuild.rolldownOptions,
      output: Array.isArray(userOutput)
        ? userOutput.map((output) => ({ ...output, entryFileNames: "entry.js" }))
        : { ...userOutput, entryFileNames: "entry.js" },
    },
  };
  const pagesConfig: Parameters<typeof vite.createBuilder>[0] = {
    ...userConfig,
    root: context.root,
    mode: builder.config.mode,
    configFile: false,
    plugins: [
      ...(userConfig.plugins ?? []),
      ...context.createPagesOnlyPlugins(pagesClientAssetsModule),
      {
        // The replayed user hooks may set build.outDir or emptyOutDir (e.g. a
        // plugin returning `{ build: { outDir } }`). Listed last and ordered
        // post, this runs after them, so the Pages server stays in
        // <outDir>/server and the App Router output already there is kept.
        name: "vinext:hybrid-pages-outdir",
        enforce: "post",
        configEnvironment: {
          order: "post",
          handler(name) {
            if (name !== "ssr") return;
            return { build: { outDir: serverOutDir, emptyOutDir: false } };
          },
        },
      },
    ],
    builder: {
      ...userConfig.builder,
      buildApp: async (pagesBuilder) => {
        await pagesBuilder.build(pagesBuilder.environments.ssr);
      },
    },
    environments: {
      ssr: {
        ...pagesEnvironment,
        consumer: "server",
      },
    },
    resolve: {
      ...userConfig.resolve,
      dedupe: [
        ...(userConfig.resolve?.dedupe ?? []),
        "react",
        "react-dom",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
      ],
    },
    customLogger: builder.config.logger as Logger,
    // Vite uses the top-level SSR entry while resolving config, before the
    // environment build runs. This preserves `apply(_, { isSsrBuild })`.
    build: pagesBuild,
  };
  const createPagesBuilder = () => vite.createBuilder(pagesConfig);
  const pagesBuilder = context.configNodeEnv
    ? await withEnvironment({ NODE_ENV: context.configNodeEnv }, createPagesBuilder)
    : await createPagesBuilder();
  await pagesBuilder.buildApp();
}

function checkStandaloneBuildPrerequisite(context: BuildLifecycleContext): void {
  if (!context.deferPostBuild && context.nextConfig.output === "standalone") {
    const vinextDistDir = path.join(resolveVinextPackageRoot(), "dist");
    if (!fs.existsSync(vinextDistDir)) {
      throw new Error(
        `vinext dist/ not found at ${vinextDistDir}. Build the vinext package before creating standalone output.`,
      );
    }
  }
}

export function prepareBuildOutput(
  context: BuildLifecycleContext,
  emptyOutDir = context.emptyOutDir,
): void {
  checkStandaloneBuildPrerequisite(context);

  cleanBuildOutput({
    root: context.root,
    outDir: resolveBuildOutDir(context),
    emptyOutDir,
    protectedDirs: context.protectedDirs,
  });
}

/** Remove `dir` except files at the same path under `keepDir`. */
function removeBuildMetadata(dir: string, keepDir: string | null): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    const keepFile = keepDir && path.join(keepDir, entry.name);
    if (entry.isDirectory()) removeBuildMetadata(file, keepFile);
    else if (!keepFile || !fs.existsSync(keepFile)) fs.rmSync(file, { force: true });
  }
  try {
    fs.rmdirSync(dir);
  } catch {}
}

type BuildPrerenderResult = PrerenderResult | null;

/**
 * Next.js's static-export warning about API routes and middleware
 * (packages/next/src/export/index.ts:646-668, v16.4.6). `next build` with
 * `output: "export"` runs exportApp with `buildExport: false`
 * (build/index.ts:1079-1083), which warns when the build has an API route or
 * a middleware/proxy, since neither runs on a static host. Returns null when
 * there is nothing to warn about.
 */
export function staticExportServerFeaturesWarning(options: {
  output: ResolvedNextConfig["output"];
  hasMiddleware: boolean;
  prerenderResult: BuildPrerenderResult | undefined;
}): string | null {
  if (options.output !== "export") return null;
  const hasApiRoutes =
    options.prerenderResult?.routes.some(
      (route) => route.status === "skipped" && route.reason === "api",
    ) ?? false;
  if (!hasApiRoutes && !options.hasMiddleware) return null;
  return (
    "Statically exporting a Next.js application via `next export` disables API routes and middleware.\n" +
    "This command is meant for static-only hosts, and is not necessary to make your application static.\n" +
    "Pages in your application without server-side data dependencies will be automatically statically exported by `next build`, including pages powered by `getStaticProps`.\n" +
    "Learn more: https://nextjs.org/docs/messages/api-routes-static-export"
  );
}

/**
 * The prerender phase a host ran before it packaged the server build, and what
 * the built `_app` and `_error` define, read while the built bundles were
 * still where vinext wrote them.
 */
type HostPrerender = {
  result: BuildPrerenderResult | undefined;
  pagesBuildInfo: PagesBuildInfo | undefined;
};

/**
 * What the built page, `_app` and `_error` modules export, for classifying
 * pages. The prerender phase read them from the server it rendered with; a
 * build without one loads them now, as Next.js's build loads them in every
 * build. One whose prerender couldn't read them already warned, so it isn't
 * asked again.
 *
 * The prerender checked what it read before rendering; what is read here is
 * checked here, so a build without a prerender fails on the same page errors
 * `next build` stops on.
 */
async function resolveBuildPagesBuildInfo(
  context: BuildLifecycleContext,
  buildOutput: VinextRouteRootConfig,
  prerenderResult: BuildPrerenderResult | undefined,
): Promise<PagesBuildInfo | undefined> {
  if (prerenderResult != null) return prerenderResult.pagesBuildInfo;
  if (!context.hasPagesDir) return undefined;
  const { readBuiltPagesBuildInfo } = await import("./run-prerender.js");
  const info = await readBuiltPagesBuildInfo({
    root: context.root,
    routeRootConfig: buildOutput,
  });
  if (info) assertPagesBuildInfoValid(info);
  return info;
}

type EnvironmentBuildConfig = { build: { outDir: string } } | undefined;

/**
 * Where each environment wrote its build. A host can move them: Nitro builds
 * the RSC and SSR environments into `<buildDir>/vite/services/<name>` and the
 * client into its public directory.
 */
function resolveServerBuildOutput(
  context: BuildLifecycleContext,
  getEnvironmentConfig: (name: string) => EnvironmentBuildConfig,
): VinextRouteRootConfig {
  return {
    ...context.routeRootConfig,
    rscOutDir: getEnvironmentConfig("rsc")?.build.outDir ?? context.routeRootConfig?.rscOutDir,
    ssrOutDir: getEnvironmentConfig("ssr")?.build.outDir ?? context.routeRootConfig?.ssrOutDir,
    clientOutDir:
      getEnvironmentConfig("client")?.build.outDir ?? context.routeRootConfig?.clientOutDir,
  };
}

/**
 * The prerender phase of `next build`: static generation, then the outputs
 * derived from it (cache adapter output, the prerender path manifest).
 * Returns undefined when no prerender is configured.
 */
async function runBuildPrerender(
  context: BuildLifecycleContext,
  buildOutput: VinextRouteRootConfig,
  publicDir: string | null,
): Promise<BuildPrerenderResult | undefined> {
  const prerenderDecision = resolveVinextPrerenderDecision({
    prerenderAllFlag: context.prerenderAll,
    vinextPrerenderConfig: context.prerenderConfig,
    nextOutput: context.nextConfig.output,
  });
  if (!prerenderDecision) return undefined;
  if (context.nextConfig.enablePrerenderSourceMaps) {
    process.setSourceMapsEnabled(true);
    Error.stackTraceLimit = Math.max(Error.stackTraceLimit, 50);
  }
  console.log(`  ${formatVinextPrerenderLabel(prerenderDecision)}`);
  const [{ emitPrerenderPathManifest }, { runPrerender }] = await Promise.all([
    import("./prerender-paths.js"),
    import("./run-prerender.js"),
  ]);
  const prerenderResult = await runPrerender({
    root: context.root,
    concurrency: context.prerenderConcurrency,
    nextConfig: context.nextConfig,
    routeRootConfig: buildOutput,
    publicDir,
  });
  if (context.nextConfig.output !== "export") {
    await finalizeCacheAdapterPrerenderOutput(context.cacheConfig, context.root, {
      clientOutDir: buildOutput.clientOutDir,
      outDir: buildOutput.outDir,
    });
  }
  await emitPrerenderPathManifest({
    root: context.root,
    nextConfig: context.nextConfig,
    pagesBuildInfo: prerenderResult?.pagesBuildInfo,
    buildIdentity: hasBuildIdentityResponseHeader(context.cacheConfig)
      ? "response-header"
      : undefined,
    responseVary: hasVerbatimResponseVary(context.cacheConfig) ? "verbatim" : undefined,
    requestRouting: hasUncachedRequestRouting(context.cacheConfig) ? "uncached-stage" : undefined,
    isResponsePolicyHeader: (name) =>
      isConfiguredCdnResponsePolicyHeader(context.cacheConfig, name),
    routeRootConfig: buildOutput,
  });
  return prerenderResult;
}

async function finalizeBuild(
  builder: ViteBuilder,
  context: BuildLifecycleContext,
  hostPrerender: HostPrerender | null,
  afterCompile: (context: BuildLifecycleContext) => Promise<void>,
): Promise<void> {
  if (context.hasAppDir && context.hasPagesDir && !context.skipHybridPagesBundle) {
    await withEnvironment(
      {
        __VINEXT_SHARED_BUILD_ID: context.nextConfig.buildId,
        __VINEXT_SHARED_PRERENDER_SECRET: context.prerenderSecret,
        __VINEXT_SHARED_REVALIDATE_SECRET: context.revalidateSecret,
        __VINEXT_SHARED_RSC_BUILD_IDENTITY: context.rscBuildIdentity,
        __VINEXT_SHARED_RSC_COMPATIBILITY_ID: context.rscCompatibilityId,
      },
      () =>
        runWithPreviewBuildCredentials(
          () => buildHybridPagesBundle(builder, context),
          context.previewBuildCredentials,
        ),
    );
  }
  // Every bundle is written now, the hybrid Pages server included; the App
  // Router type check and static generation come next, as in `next build`.
  await afterCompile(context);

  if (context.deferPostBuild) {
    return;
  }

  const buildOutput = resolveServerBuildOutput(
    context,
    (name) => builder.environments[name]?.config,
  );
  // A host that packages the server build itself (Nitro) had the prerender
  // phase run before it bundled, so its output could ship; reuse that result.
  const prerenderResult = hostPrerender
    ? hostPrerender.result
    : await runBuildPrerender(
        context,
        buildOutput,
        builder.environments.client?.config.publicDir || null,
      );

  // A static export deploys the client output as is, with no server to keep
  // the build metadata in `.vite/` private, and Next.js's `out/` has no such
  // files. Nothing reads them once the build is done. Files `public/.vite/`
  // copied in stay, as Next.js copies all of public/.
  const staticExportWarning = staticExportServerFeaturesWarning({
    output: context.nextConfig.output,
    hasMiddleware:
      context.traceRootEntries?.some((entry) => entry === "middleware" || entry === "proxy") ??
      false,
    prerenderResult,
  });
  if (staticExportWarning) console.warn(staticExportWarning);

  if (context.nextConfig.output === "export") {
    const clientOutDir = buildOutput.clientOutDir ?? path.join("dist", "client");
    const publicDir = builder.environments.client?.config.publicDir;
    removeBuildMetadata(
      path.resolve(context.root, clientOutDir, ".vite"),
      publicDir ? path.join(publicDir, ".vite") : null,
    );
  }

  // Pages are classified from their built modules before the standalone
  // output copies them, so every output reports the same classification.
  const pagesBuildInfo = hostPrerender
    ? hostPrerender.pagesBuildInfo
    : await resolveBuildPagesBuildInfo(context, buildOutput, prerenderResult);

  // Next.js runs writeStandaloneDirectory after static generation and passes it
  // the collected staticPages, so the standalone tree contains the prerendered
  // output. Emit standalone after the prerender phase so dist/standalone ships
  // the same artifacts instead of silently dropping them. Next.js prints its
  // route tree after writing it (build/index.ts:4786-4830), so the report
  // follows here too, and the command that starts the server comes last.
  let standaloneMessage: string[] | null = null;
  if (context.nextConfig.output === "standalone") {
    const { emitStandaloneOutput } = await import("./standalone.js");
    const { outputFileTracingIncludes, outputFileTracingExcludes } = context.nextConfig;
    let outputFileTracing: Parameters<typeof emitStandaloneOutput>[0]["outputFileTracing"];
    if (
      Object.keys(outputFileTracingIncludes).length > 0 ||
      Object.keys(outputFileTracingExcludes).length > 0
    ) {
      // Route keys match the names Next.js gives each server entry
      // (packages/next/src/build/collect-build-traces.ts), as under Nitro.
      const { collectTraceRouteNames } = await import("./nitro-trace-includes.js");
      outputFileTracing = {
        routes: await collectTraceRouteNames({
          appDir: context.hasAppDir ? context.protectedDirs?.app || null : null,
          pagesDir: context.hasPagesDir ? context.protectedDirs?.pages || null : null,
          pageExtensions: context.nextConfig.pageExtensions,
          rootEntries: context.traceRootEntries,
        }),
        includes: outputFileTracingIncludes,
        excludes: outputFileTracingExcludes,
      };
    }
    const standalone = emitStandaloneOutput({
      root: context.root,
      outDir: resolveBuildOutDir(context),
      outputFileTracing,
    });
    const standaloneDir = path.relative(context.root, standalone.standaloneDir);
    const scriptPath = path.join(standaloneDir, "server.js");
    // node would read a leading "-" as an option.
    const serverScript = scriptPath.startsWith("-") ? `./${scriptPath}` : scriptPath;
    // Single-quote any path a POSIX shell would split or expand.
    const serverArg = /^[\w@%+=:,./-]+$/.test(serverScript)
      ? serverScript
      : `'${serverScript.replaceAll("'", "'\\''")}'`;
    standaloneMessage = [
      `  Generated standalone output in ${standaloneDir}/`,
      `  Start it with: node ${serverArg}\n`,
    ];
  }

  const { printBuildReport } = await import("./report.js");
  await printBuildReport({
    root: context.root,
    pageExtensions: context.nextConfig.pageExtensions,
    prerenderResult: prerenderResult ?? undefined,
    pagesBuildInfo,
    cacheComponents: context.nextConfig.cacheComponents,
    expireTime: context.nextConfig.expireTime,
    hasMiddleware:
      context.traceRootEntries?.some((entry) => entry === "middleware" || entry === "proxy") ??
      false,
  });
  if (standaloneMessage === null) {
    console.log("\n  Build complete.\n");
    return;
  }
  console.log();
  for (const line of standaloneMessage) console.log(line);
}

export function createBuildLifecyclePlugins(options: {
  createContext: () => BuildLifecycleContext;
  isEnabled: (builder: Pick<ViteBuilder, "config">) => boolean;
  onComplete?: () => void;
  onPrepare?: () => void;
  shouldDeferPostBuild?: () => boolean;
  shouldPrepare: (config: UserConfig | ResolvedConfig) => boolean;
  shouldBuildPlainPages: () => boolean;
  /**
   * The environment whose build packages the server output (`nitro` under
   * Nitro). The prerender phase then runs as that build starts, after the
   * client, RSC and SSR environments are built, so its output can ship.
   */
  prerenderBeforeEnvironment?: () => string | undefined;
  /**
   * Called once the prerender phase ran before the host packaged the server,
   * with the directory holding `vinext-prerender.json` and
   * `prerendered-routes/`.
   */
  onHostPrerendered?: (manifestDir: string) => void;
}): Plugin[] {
  let outputPrepared = false;
  // Set when the prerender phase ran before a host packaged the server.
  let hostPrerender: HostPrerender | null = null;
  // `next build` logs "Compiled successfully in <duration>" once its bundles
  // are written and before static generation (packages/next/src/build/index.ts,
  // after turbopackBuild/webpackBuild). Deployments and the Next.js test suite
  // read that line as the sign the build compiled.
  let compileStartedAt: number | null = null;
  const logCompiled = () => {
    if (compileStartedAt === null) return;
    const seconds = (performance.now() - compileStartedAt) / 1000;
    compileStartedAt = null;
    console.log(`  ✓ Compiled successfully in ${formatCompileDuration(seconds)}`);
  };
  // `next build` type checks a Pages Router app before it compiles and an App
  // Router app after (packages/next/src/build/index.ts, the two
  // startTypeChecking calls). Set when a build starts; the check runs once.
  let typeCheckPending = false;
  // The Vite config file the build loaded, which the check leaves out.
  let viteConfigFile: string | undefined;
  const runTypeCheck = async (context: BuildLifecycleContext) => {
    if (!typeCheckPending) return;
    typeCheckPending = false;
    const { startTypeChecking } = await import("./typescript/type-check.js");
    const sourceDir = (name: "app" | "pages") => {
      const dir = context.protectedDirs?.[name];
      return typeof dir === "string" ? dir : null;
    };
    await startTypeChecking({
      root: context.root,
      typescript: context.nextConfig.typescript,
      appDir: context.hasAppDir ? sourceDir("app") : null,
      pagesDir: context.hasPagesDir ? sourceDir("pages") : null,
      viteConfigFile,
    });
  };
  const afterCompile = async (context: BuildLifecycleContext) => {
    logCompiled();
    if (context.hasAppDir) await runTypeCheck(context);
  };
  const createContext = (): BuildLifecycleContext => ({
    ...options.createContext(),
    deferPostBuild: options.shouldDeferPostBuild?.(),
  });
  // Nitro bundles the RSC and SSR builds into its own server output after
  // vinext's environments are built, and only then would the finalize hook
  // run. `next build` statically generates before it writes the deployable
  // output, so prerender as the host's own environment starts building: the
  // built RSC and SSR environments are complete, the client build still has
  // its manifest, and what the prerender writes (concrete paths injected into
  // the RSC build, the prerendered routes) reaches the host's bundle.
  const hostPrerenderPlugin: Plugin = {
    name: "vinext:build-lifecycle-host-prerender",
    apply: "build",
    buildStart: {
      // Before the host's own setup removes build metadata from the client
      // output, and with the other buildStart hooks waiting for it.
      order: "pre",
      sequential: true,
      async handler() {
        const environment = this.environment;
        const hostEnvironment = options.prerenderBeforeEnvironment?.();
        if (!hostEnvironment || !environment || environment.mode !== "build") return;
        if (environment.name !== hostEnvironment) return;
        const config = environment.getTopLevelConfig();
        if (!options.isEnabled({ config })) return;
        const context = createContext();
        if (context.deferPostBuild) return;
        // The host's own packaging is not compilation of the app.
        await afterCompile(context);
        const buildOutput = resolveServerBuildOutput(context, (name) => config.environments[name]);
        const result = await runBuildPrerender(context, buildOutput, config.publicDir || null);
        hostPrerender = {
          result,
          pagesBuildInfo: await resolveBuildPagesBuildInfo(context, buildOutput, result),
        };
        if (result && context.nextConfig.output !== "export") {
          options.onHostPrerendered?.(path.join(resolveBuildOutDir(context), "server"));
        }
      },
    },
  };
  const finalizePlugin: Plugin = {
    name: "vinext:build-lifecycle-finalize",
    apply: "build",
    enforce: "post",
    configResolved: {
      order: "post",
      handler(config) {
        const plugins = config.plugins as Plugin[];
        const index = plugins.indexOf(finalizePlugin);
        if (index !== -1 && index !== plugins.length - 1) {
          plugins.push(...plugins.splice(index, 1));
        }
      },
    },
    buildApp: {
      order: "post",
      async handler(builder) {
        if (!options.isEnabled(builder)) return;
        const prerendered = hostPrerender;
        hostPrerender = null;
        await finalizeBuild(builder, createContext(), prerendered, afterCompile);
        options.onComplete?.();
      },
    },
  };
  return [
    {
      name: "vinext:build-lifecycle-prepare",
      apply: "build",
      configResolved: {
        order: "pre",
        handler(config) {
          if (outputPrepared || !options.shouldPrepare(config)) return;
          const context = createContext();
          context.protectedDirs = { ...context.protectedDirs, public: config.publicDir };
          // A raw `emptyOutDir: false` stays the escape hatch; otherwise follow
          // the resolved value, which later config hooks may have set.
          if (context.emptyOutDir !== false && typeof config.build.emptyOutDir === "boolean") {
            context.emptyOutDir = config.build.emptyOutDir;
          }
          // Report a missing standalone prerequisite before onPrepare runs its checks.
          checkStandaloneBuildPrerequisite(context);
          options.onPrepare?.();
          prepareBuildOutput(context);
          outputPrepared = true;
        },
      },
      buildApp: {
        order: "pre",
        async handler(builder) {
          if (!options.isEnabled(builder)) return;
          // Ordered pre, this runs before Vite builds any environment.
          typeCheckPending = true;
          viteConfigFile = builder.config.configFile;
          const context = createContext();
          if (!context.hasAppDir) await runTypeCheck(context);
          compileStartedAt = performance.now();
          if (!options.shouldBuildPlainPages()) return;
          for (const name of ["client", "ssr"]) {
            const environment = builder.environments[name];
            if (environment && !environment.isBuilt) await builder.build(environment);
          }
        },
      },
    },
    finalizePlugin,
    hostPrerenderPlugin,
  ];
}
