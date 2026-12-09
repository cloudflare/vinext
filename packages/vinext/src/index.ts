import type {
  Alias,
  CSSModulesOptions,
  DevEnvironment,
  ESTree,
  HotUpdateOptions,
  Logger,
  Plugin,
  PluginOption,
  ResolvedConfig,
  ResolverFunction,
  SassPreprocessorOptions,
  UserConfig,
  ViteDevServer,
} from "vite";
import {
  createIdResolver,
  createLogger,
  defaultClientConditions,
  defaultExternalConditions,
  defaultServerConditions,
  esmExternalRequirePlugin,
  isRunnableDevEnvironment,
  transformWithOxc,
} from "vite";
import {
  hasImportAttributes,
  isTypeOnlyImport,
  parseModuleRecord,
  parseProgram,
  TRIVIA_PATTERN,
  type ModuleRecord,
} from "./plugins/ast-utils.js";
import {
  pagesRouter,
  apiRouter,
  hasPagesRouterFiles,
  invalidateRouteCache,
  matchRoute,
} from "./routing/pages-router.js";
import { matchRouteWithTrieRawPathnameExcluding } from "./routing/route-matching.js";
import {
  generatePagesRequestEntry as _generatePagesRequestEntry,
  generatePagesResponseEntry as _generatePagesResponseEntry,
  generateServerEntry as _generateServerEntry,
} from "./entries/pages-server-entry.js";
import {
  compileClientMiddlewareMatchers,
  generateClientEntry as _generateClientEntry,
} from "./entries/pages-client-entry.js";
import {
  appRouteGraph,
  appRouter,
  invalidateAppRouteCache,
  matchAppRoute,
} from "./routing/app-router.js";
import {
  buildViteResolveExtensions,
  normalizeViteResolveExtensions,
  createValidFileMatcher,
  routeSourceOptimizeEntries,
  findFileWithExts,
  findRouteFileWithExts,
} from "./routing/file-matcher.js";
import { patchViteBaseMiddleware } from "./server/dev-base-path.js";
import { createSSRHandler } from "./server/dev-server.js";
import { handleApiRoute } from "./server/api-handler.js";
import {
  patchSetHeaderWithCookieSupport,
  setHeaderWithoutCookieMerge,
} from "./server/patch-set-header.js";
import { signalFromNodeResponse } from "./server/node-response-signal.js";
import {
  DEFAULT_DEVICE_SIZES,
  DEFAULT_IMAGE_SIZES,
  isImageOptimizationPath,
  resolveDevImageRedirect,
} from "./server/image-optimization.js";
import {
  CACHEABILITY_MANIFEST_MODULE,
  CACHEABILITY_REQUEST_PROJECTION_MODULE,
} from "./server/cacheability-manifest.js";
import { PREGENERATED_CONCRETE_PATHS_MODULE } from "./server/pregenerated-concrete-paths.js";
import {
  isAppInterceptRenderedDynamically,
  isAppPageRouteRenderedDynamically,
  readAppInterceptInstantConfig,
  readAppPageRouteInstantConfig,
  readAppPageRouteHasPartialPrefetching,
  readAppInterceptPrefetchHints,
  readAppPageRoutePrefetchHints,
} from "./build/app-page-static-eligibility.js";
import {
  createOutputRootExternalsPlugin,
  OutputRootExternals,
} from "./build/output-root-externals.js";
import { createCanonicalPathCache } from "./utils/canonical-path-cache.js";

import { installSocketErrorBackstop } from "./server/socket-error-backstop.js";
import { installDevShellValidationChannel } from "./server/dev-shell-validation-channel.js";
import {
  shouldInvalidateAppRouteFile,
  shouldRevalidateAppRouteRuntimeFile,
} from "./server/dev-route-files.js";
import {
  createAppRouteRuntimeFingerprint,
  resolveAppRouteBuildRuntimes,
} from "./build/app-route-runtime.js";
import { createDirectRunner } from "./server/dev-module-runner.js";
import { createDevUseCacheProbe } from "./server/dev-use-cache-probe.js";
import {
  getUseCacheProbe,
  setUseCacheProbe,
  type UseCacheProbe,
} from "vinext/shims/internal/use-cache-probe";
import {
  generateAppRequestRscEntry,
  generateAppResponseRscEntry,
  generateRscEntry,
} from "./entries/app-rsc-entry.js";
import {
  appDirectoryNotFoundPath,
  appLayoutRouteMissFiles,
  rootBoundaryFiles,
  rootBoundaryRouteFiles,
} from "./entries/app-rsc-manifest.js";
import { generateSsrEntry } from "./entries/app-ssr-entry.js";
import { createRscReactDomServerPlugin } from "./plugins/rsc-react-dom-server.js";
import { resolveRuntimeEntryModule } from "./entries/runtime-entry-module.js";
import {
  VIRTUAL_CDN_CACHE_ADAPTER,
  VIRTUAL_CACHE_ADAPTERS,
  generateCdnCacheAdapterModule,
  generateCacheAdaptersModule,
  canLoadCacheHandlerNatively,
  VINEXT_CACHE_CONFIG_PLUGIN_PROPERTY,
  type VinextCacheConfig,
} from "./cache/cache-adapters-virtual.js";
import type { VinextMultiStageOutput } from "./server/multi-stage.js";
import {
  VIRTUAL_IMAGE_ADAPTERS,
  generateImageAdaptersModule,
  type VinextImageConfig,
} from "./image/image-adapters-virtual.js";
import {
  generateBrowserEntry,
  generateBrowserRouteManifestModule,
  toClientRouterFilterInterceptPrefixes,
  toHashedRouteHandlerRoutes,
  toLinkPrefetchRoutes,
} from "./entries/app-browser-entry.js";
import {
  extractMiddlewareMatcherConfig,
  extractMiddlewareMatcherConfigValue,
  hasExportedName,
} from "./build/report.js";
import { createActionOwnerManifestPlugin } from "./plugins/action-owner-manifest.js";
import {
  collectDevPagesFontOwners,
  createFontOwnerManifestPlugin,
  createPagesFontOwnerManifestPlugin,
} from "./plugins/font-owner-manifest.js";
import { fontOwnerKey } from "./build/font-owner-manifest.js";
import { createServerModuleScopePlugin, realDirectoryPath } from "./plugins/server-module-scope.js";
import {
  normalizePathnameForRouteMatch,
  normalizePathnameForRouteMatchStrict,
} from "./routing/utils.js";
import { hasBasePath, restoreBasePath, stripBasePath } from "./utils/base-path.js";
import { serializeCacheLifeProfiles } from "./utils/cache-life-profiles.js";
import {
  createRscCompatibilityId,
  findNextConfigPath,
  lightningCssFeatureNamesToMask,
  VINEXT_NEXT_CONFIG_PLUGIN_PROPERTY,
  loadNextConfig,
  resolveNextConfigInput,
  resolveNextConfig,
  type NextConfig,
  type NextConfigInput,
  type ResolvedNextConfig,
} from "./config/next-config.js";
import { loadDotenv, unloadDotenv } from "./config/dotenv.js";
import type { RscPluginOptions } from "@vitejs/plugin-rsc";
import { loadOrGenerateServerActionsEncryptionKey } from "./build/server-actions-encryption-key.js";
import {
  findOpenTelemetryPackages,
  mergeServerExternalPackages,
} from "./config/server-external-packages.js";

import { findMiddlewareFile, isProxyFile, runMiddleware } from "./server/middleware.js";
import { validateMiddlewareMatcherPatterns } from "./server/middleware-matcher-pattern.js";
import {
  encodeUrlParserIgnoredCharacters,
  isNextDataPathname,
  normalizeNextDataPagePathname,
  parseNextDataPathname,
  shouldAddTrailingSlashToPagesDataPath,
  urlParserCreatesPagesDataPath,
} from "./server/pages-data-route.js";
import {
  resolvePagesI18nRequest,
  shouldRestoreLocaleRootTrailingSlash,
} from "./server/pages-i18n.js";
import {
  isMiddlewareSetCookieHeader,
  MIDDLEWARE_NEXT_HEADER,
  MIDDLEWARE_REWRITE_HEADER,
  NEXTJS_DEPLOYMENT_ID_HEADER,
  VINEXT_MW_CTX_HEADER,
  VINEXT_REVALIDATE_HOST_HEADER,
  VINEXT_TIMING_HEADER,
} from "./server/headers.js";
import { logRequest, now } from "./server/request-log.js";
import { normalizePath } from "./server/normalize-path.js";
import { removeRequestHeaders } from "./server/remove-request-headers.js";
import {
  basePathRootRedirect,
  canonicalizeRequestUrlPathname,
  INTERNAL_HEADERS,
  isOpenRedirectShaped,
  normalizeTrailingSlash,
  sendRepeatedSlashRedirect,
  VINEXT_INTERNAL_HEADERS,
} from "./server/request-pipeline.js";
import {
  findInstrumentationClientFile,
  findInstrumentationFile,
  runInstrumentation,
} from "./server/instrumentation.js";
import { PHASE_PRODUCTION_BUILD, PHASE_DEVELOPMENT_SERVER } from "vinext/shims/constants";
import { precompressAssets } from "./build/precompress.js";
import {
  createBuildLifecyclePlugins,
  VINEXT_BUILD_LIFECYCLE_CONFIG,
  type BuildLifecycleInvocation,
} from "./build/lifecycle.js";
import {
  claimViteCliDevInvocation,
  reserveViteCliDevInvocation,
  applyDevServerDefaults,
  createDevServerLifecyclePlugin,
  VINEXT_DEV_CLI_LIFECYCLE,
  VINEXT_DEV_RESTART_CONFIG,
} from "./cli-dev-config.js";
import { ensureAssetsIgnore } from "./build/assets-ignore.js";
import {
  registerNitroPublicFiles,
  type NitroPublicFilesOptions,
} from "./build/nitro-public-files.js";
import type { TracedFiles, TracedPackages } from "./build/nitro-trace-includes.js";
import {
  mergeNitroTraceDeps,
  nitroTracedExternals,
  type NitroTraceDep,
} from "./build/nitro-trace-deps.js";
import {
  emitNitroPrerenderOutput,
  registerNitroPrerenderAssetsPlugin,
} from "./build/nitro-prerender-output.js";
import {
  emitNextClientRuntimeManifests,
  getPagesManifestPage,
} from "./build/next-client-runtime-manifests.js";
import { collectInlineCssManifest, injectInlineCssManifestGlobal } from "./build/inline-css.js";
import { validateDevRequest } from "./server/dev-origin-check.js";
import { fromFetchRequestMethod, toFetchRequestMethod } from "./server/fetch-forbidden-method.js";
import { readTrustedRevalidationHostname } from "./server/revalidation-host.js";
import { sealForwardedMiddlewareContext } from "./server/forwarded-middleware-context.js";
import { installDevStackSourcemapMiddleware } from "./server/dev-stack-sourcemap.js";
import {
  getRequestReceivedTime,
  resetFrameworkRequestRoute,
  traceFrameworkRequest,
} from "./server/request-tracing.js";

import {
  getMetadataImageRouteKind,
  invalidateMetadataFileCache,
  METADATA_FILE_MAP,
  scanMetadataFiles,
  type MetadataFileRoute,
} from "./server/metadata-routes.js";

import {
  runPagesRequest,
  type PagesPipelineDeps,
  type PagesPipelineResult,
  type MiddlewareResult,
} from "./server/pages-request-pipeline.js";
import {
  pagesRouteHasPriorityOverAppRoute,
  validateHybridRouteConflicts,
} from "./server/hybrid-route-priority.js";
import { proxyExternalRequest } from "./config/config-matchers.js";
import { collectConfigSources, compileConfigSource } from "./config/config-source.js";
import { encodeMiddlewareRequestHeaders } from "./utils/middleware-request-headers.js";
import {
  detectPackageManager,
  formatCloudflareViteEnvironmentError,
  formatMissingCloudflarePluginError,
  hasWranglerConfig,
} from "./utils/project.js";
import {
  findWranglerConfigFile,
  formatWeakRefCompatWarning,
  readWranglerCompatibility,
} from "./utils/wrangler-compat.js";
import {
  hasReactCompilerPlugin,
  isReactCompilerPlugin,
  isReactCompilerRequested,
  reactCompilerUnsupportedMessage,
} from "./utils/react-compiler-support.js";
import { isUnknownRecord as isRecord } from "./utils/record.js";
import { escapeRegExp } from "./utils/regex.js";
import { VIRTUAL_MODULE_ID_RE, VIRTUAL_PREFIX } from "./utils/virtual-module.js";
import {
  ASSET_PREFIX_URL_DIR,
  resolveAssetsDir,
  assetPrefixPathname,
  isAbsoluteAssetPrefix,
  isNextStaticPath,
} from "./utils/asset-prefix.js";
import {
  assertNoPublicDirAssetConflict,
  assertNoPublicPageConflicts,
  assertNoPublicNextRequestConflict,
} from "./build/public-dir-conflict.js";
import {
  getTypeScriptVersionWarning,
  isTypeScriptIntentFile,
  type TypeScriptVersionCheck,
} from "./build/verify-typescript-version.js";
import { renderVinextBuiltUrl } from "./utils/built-asset-url.js";
import { asyncHooksStubPlugin } from "./plugins/async-hooks-stub.js";
import { createBuiltinUserlandRequirePlugin } from "./plugins/builtin-userland-require.js";
import { createCjsInteropEsModulePlugin } from "./plugins/cjs-interop-esmodule.js";
import { createCjsDefaultImportInteropPlugin } from "./plugins/cjs-default-import-interop.js";
import { createEdgeRuntimeConditionsPlugin } from "./plugins/edge-runtime-conditions.js";
import { createEdgeRuntimeDeprecationPlugin } from "./plugins/edge-runtime-deprecation.js";
import {
  APP_ROUTE_SCRIPT_MODULE_ID_RE,
  createAppRouteRuntimePlugin,
  createAppRouteRuntimeServerReferenceMap,
  registerAppRouteRuntimeDevServerReference,
  registerAppRouteRuntimeServerReferences,
  runtimeFromId,
  withoutAppRouteRuntime,
} from "./plugins/app-route-runtime.js";
import {
  createFlightSchedulerPlugin,
  flightSchedulerOptimizeDepsPlugin,
} from "./plugins/flight-scheduler.js";
import { createNitroDevDepsOptimizerGatePlugin } from "./plugins/nitro-dev-deps-optimizer-gate.js";
import { createClientCompileHintsPlugin } from "./plugins/client-compile-hints.js";
import { clientReferenceDedupPlugin } from "./plugins/client-reference-dedup.js";
import { dataUrlCssPlugin } from "./plugins/css-data-url.js";
import {
  createCssModuleImportCompatibilityPlugin,
  createCssModuleSideEffectsPlugin,
} from "./plugins/css-module-imports.js";
import { createCssTargetPlugin } from "./plugins/css-target.js";
import {
  createRouteClientReferencesFallbackPlugin,
  createRscClientReferenceLoadersPlugin,
} from "./plugins/rsc-client-reference-loaders.js";
import { createRscReferenceValidationNormalizerPlugin } from "./plugins/rsc-reference-validation-normalizer.js";
import { createRscClientPackageProxyRecoveryPlugin } from "./plugins/rsc-client-package-proxy-recovery.js";
import { createCommonJsUseClientPlugins } from "./plugins/cjs-use-client.js";
import { createScanBuildCssPlugin } from "./plugins/scan-build-css.js";
import {
  createInstrumentationClientTransformPlugin,
  createInstrumentationServerTransformPlugin,
} from "./plugins/instrumentation-client.js";
import { createNextIntlCatalogPlugin } from "./plugins/next-intl-catalog.js";
import { createWebpackLoadersPlugin } from "./plugins/webpack-loaders.js";
import { createStyledJsxPlugin, styledJsxExternalSpecifiers } from "./plugins/styled-jsx.js";
import { createSwcPluginsPlugin } from "./plugins/swc-plugins.js";
import { createNextCjsViewsPlugin } from "./plugins/next-cjs-views.js";
import { resolveVinextPackageRoot } from "./utils/vinext-root.js";
import { createEmotionMdxPlugin, createEmotionPlugin } from "./plugins/emotion.js";
import { createNextSwcLoader } from "./plugins/next-swc.js";
import { createLayoutOwnedGlobalCssPlugin } from "./plugins/layout-owned-global-css.js";
import { createPagesGlobalCssImportsPlugin } from "./plugins/pages-global-css-imports.js";
import { createNextTsconfigWatchPlugin } from "./plugins/next-tsconfig-watch.js";
import { loadNextTsconfig, type NextTsconfig } from "./config/tsconfig-paths.js";
import { syncViteTsconfig } from "./config/vite-tsconfig.js";
import { isLinkedWorkspacePackage, resolveInstalledPackage } from "./utils/installed-package.js";
import {
  generateInstrumentationClientInjectModule,
  INSTRUMENTATION_CLIENT_EMPTY_MODULE,
  isPackageInjectSpecifier,
} from "./client/instrumentation-client-inject.js";
import { createMiddlewareServerOnlyPlugin } from "./plugins/middleware-server-only.js";
import { createAppSegmentConfigValidationPlugin } from "./plugins/app-segment-config-validation.js";
import {
  createIncompatibleSegmentConfigFileMatcher,
  createIncompatibleSegmentConfigPlugin,
} from "./plugins/app-incompatible-segment-config.js";
import { createMetadataImageDefaultExportPlugin } from "./plugins/metadata-image-default-export.js";
import {
  bundledReactSpecifiers,
  createPagesNodeExternalsPlugin,
  pagesExternalCandidates,
} from "./plugins/pages-node-externals.js";
import { createCloudflareDevModuleUrlsPlugin } from "./plugins/cloudflare-dev-module-urls.js";
import { createDeploymentIdChunkImportsPlugin } from "./plugins/deployment-id-chunk-imports.js";
import { validateMiddlewareModuleExports } from "./plugins/middleware-export-validation.js";
import {
  collectAppDefaultSegmentPaths,
  isAppSegmentConfigFile,
  MDX_MODULE_ID_RE,
  REVALIDATE_EXPORT_CANDIDATE_RE,
  validateAppSegmentRevalidate,
} from "./plugins/app-segment-revalidate-validation.js";
import {
  APP_CLIENT_ENTRY_EXPORT_CANDIDATE_RE,
  validateAppClientEntryExports,
} from "./plugins/app-client-entry-exports.js";
import { assertPartytownInstalled } from "./build/verify-partytown-setup.js";
import {
  createOptimizeImportsPlugin,
  getOptimizedPackageNames,
  SUBPATH_OPTIMIZE_PACKAGES,
} from "./plugins/optimize-imports.js";
import { createDevReexportFollowingPlugin } from "./plugins/dev-reexport-following.js";
import { createDynamicPreloadMetadataPlugin } from "./plugins/dynamic-preload-metadata.js";
import { createOgInlineFetchAssetsPlugin, createOgAssetsPlugin } from "./plugins/og-assets.js";
import { createServerUrlAssetsPlugin } from "./plugins/server-url-assets.js";
import { createOgHarfbuzzPlugin } from "./plugins/og-harfbuzz.js";
import {
  createUseCacheCallablePlugin,
  findModuleUseCacheDirective,
} from "./plugins/use-cache-callable.js";
import { createDevRouteRescan } from "./routing/dev-route-rescan.js";
import { generateRouteTypes } from "./typegen.js";
import { collectHostEntryOptimizeDepsIncludes } from "./plugins/host-entry-optimize-deps.js";
import { findPrebundlableFrameworkExcludes } from "./plugins/rsc-framework-optimize-deps.js";
import {
  mergeOptimizeDepsExclude,
  SSR_EXTERNAL_REACT_ENTRIES,
  VINEXT_OPTIMIZE_DEPS_EXCLUDE,
} from "./plugins/rsc-client-shim-excludes.js";
import { createServerExternalsManifestPlugin } from "./plugins/server-externals-manifest.js";
import { createNitroRequiredExternalsPlugin } from "./plugins/nitro-required-externals.js";
import { createCreateRequireCallsPlugin } from "./plugins/create-require-calls.js";
import { createTransitiveExternalsPlugin } from "./plugins/transitive-externals.js";
import { createExternalNextShimsPlugin } from "./plugins/external-next-shims.js";
import { registerNitroExternalNextShims } from "./build/nitro-external-next-shims.js";
// Keep this source-relative: resolving through vinext's package export can read
// a stale built copy while developing or testing the source tree.
// oxlint-disable-next-line vinext-local/prefer-import-alias
import publicNextShimMapJson from "./shims/public-shim-map.json" with { type: "json" };
import {
  VIRTUAL_GOOGLE_FONTS,
  RESOLVED_VIRTUAL_GOOGLE_FONTS,
  parseStaticObjectLiteral,
  generateGoogleFontsVirtualModule,
  createFontOwnerPlugin,
  createGoogleFontsPlugin,
  createLocalFontsPlugin,
} from "./plugins/fonts.js";
import { createFontCssPlugin, createFontCssStore } from "./plugins/font-css.js";
import { computeClientRuntimeMetadata } from "./utils/client-runtime-metadata.js";
import {
  VINEXT_CLIENT_ENTRY_MANIFEST,
  VINEXT_CLIENT_REFERENCE_SOURCES,
  type ClientEntryManifest,
} from "./utils/client-entry-manifest.js";
import {
  PAGES_CLIENT_ASSETS_MODULE,
  buildPagesClientAssetsModule,
  collectClientBuildFiles,
  writePagesClientAssetsModuleIfMissing,
} from "./build/pages-client-assets-module.js";
import { readPrerenderSecret, readServerRuntimeOutputDirs } from "./build/server-manifest.js";
import {
  createPreviewBuildCredentials,
  getPreviewBuildCredentials,
  type PreviewBuildCredentials,
} from "./build/preview-credentials.js";
import {
  createModuleDependencyCache,
  ModuleDependencyStore,
  type ModuleDependencyEntry,
} from "./build/module-dependency-cache.js";
import { createLocalPostcssConfig, resolvePostcssStringPlugins } from "./plugins/postcss.js";
import {
  buildSassPreprocessorOptions,
  createSassCssUrlAssetImporter,
  createSassTsconfigPathImporters,
  createSassCssImportResolutionPlugin,
  createSassTildeCssImportPlugin,
  createSassTildeImporter,
  createSassAwareFileSystemLoader,
  wrapSassTildeAdditionalData,
  type SassTsconfigPathAlias,
} from "./plugins/sass.js";
import {
  assertClientOutDirIsSeparate,
  createClientOutputFileNameDefaults,
  findUnsupportedClientOutputFileNames,
  getOutputFileNames,
  createClientManualChunks,
  createClientCodeSplittingConfig,
  createClientAssetFileNames,
  createWorkerFileNames,
  createMultiStageCodeSplittingConfig,
  createMultiStageChunkFileNames,
  createRscFrameworkChunkOutputConfig,
  getClientTreeshakeConfig,
  getBuildBundlerOptions,
  withBuildBundlerOptions,
} from "./build/client-build-config.js";
import {
  assertOutputDirIsSafe,
  resolveEnvironmentOutputDirs,
  type ProtectedSourceDirs,
} from "./build/clean-output.js";
import { copyFsDeny, getBuildOutputFsDeny } from "./build/fs-deny.js";
import {
  collectClientReferenceChunks,
  collectClientReferenceSources,
} from "./build/client-reference-chunks.js";
import {
  markCssUrlAssetReferences,
  restoreDedupedCssAssetReferences,
} from "./build/css-url-assets.js";
import {
  augmentSsrManifestFromBundle,
  tryRealpathSync,
  relativeWithinRoot,
  type BundleBackfillChunk,
} from "./build/ssr-manifest.js";
import {
  EXPORT_ALL_CANDIDATE_FILTER,
  hasExportAllCandidate,
  stripServerExports,
  validatePageExports,
} from "./plugins/strip-server-exports.js";
import { removeConsoleCalls } from "./plugins/remove-console.js";
import {
  CODEMOD_COMMENT_EXCLUDED_ID_RE,
  CODEMOD_COMMENT_MODULE_ID_RE,
  CODEMOD_ERROR_COMMENT_RE,
  findCodemodCommentError,
} from "./plugins/codemod-comments.js";
import { isForeignNodeModule } from "./utils/package-name.js";
import {
  SASS_MODULE_EXCLUDED_ID_RE,
  SASS_MODULE_ID_RE,
  createSassInstallGate,
  isSassInstalled,
  sassNotInstalledMessage,
} from "./plugins/sass-install-check.js";
import {
  createImportMetaUrlPlugin,
  type EmittedModuleFileNameResolver,
} from "./plugins/import-meta-url.js";
import { findWorkspaceRoot } from "./utils/find-root.js";
import {
  createDevWorkerImageImportsPlugin,
  createWorkerImageImportsPlugin,
} from "./plugins/worker-image-imports.js";
import { createClientGraphServerApisPlugin } from "./plugins/client-graph-server-apis.js";
import {
  BLUR_QUALITY,
  getStaticImageBlur,
  type StaticImageBlur,
} from "./build/static-image-blur.js";
import {
  createWorkerServerOnlyImportsPlugin,
  SERVER_ONLY_SPECIFIER_RE,
} from "./plugins/worker-server-only-imports.js";
import { createWorkerUseServerPlugins } from "./plugins/worker-use-server.js";
import { createInlineServerActionPlugin } from "./plugins/inline-server-actions.js";
import { createRequireContextPlugin } from "./plugins/require-context.js";
import { createForeignTypeScriptPlugin } from "./plugins/foreign-typescript.js";
import {
  addCommonJsNamedExports,
  commonJsEsmFacadeOptimizeDepsPlugin,
  stripEsmCommonJsExportFacade,
} from "./plugins/commonjs-esm-facade.js";
import { commonJsProloguePlugin } from "./plugins/commonjs-prologue.js";
import { COMMONJS_SYNTAX_CODE_FILTER } from "./plugins/commonjs-syntax.js";
import {
  createRequireConditionResolutionPlugin,
  isConditionalRequireScriptModuleId,
} from "./plugins/require-condition-resolution.js";
import { createExtensionlessDynamicImportPlugin } from "./plugins/extensionless-dynamic-import.js";
import { createWasmModuleImportPlugin } from "./plugins/wasm-module-import.js";
import { createEmptyAliasPlugin } from "./plugins/empty-alias.js";
import { createMdxImportSourcePlugin } from "./plugins/mdx-import-source.js";
import {
  maskFunctionScopedRequires,
  restoreFunctionScopedRequires,
} from "./plugins/lazy-require.js";
import { createConcurrentRouterQueuePlugin } from "./plugins/concurrent-router-queue.js";
import { createServiceWorkerPlugin } from "./plugins/service-worker.js";
import {
  appendHeadersRule,
  SERVICE_WORKER_CACHE_CONTROL,
  serviceWorkerAllowedHeader,
  serviceWorkerHeadersRule,
  serviceWorkerOutputDir,
} from "./utils/service-worker.js";
import { createJsonImportAttributesPlugin } from "./plugins/json-import-attributes.js";
import { createBabelConfigPlugin } from "./plugins/babel-config.js";
import {
  consumerEnvironmentConditionFilter,
  getTypeofWindowReplacement,
  mayFoldChangeScannedImports,
  mayReplaceConsumerEnvironmentConditions,
  replaceConsumerEnvironmentConditions,
} from "./plugins/typeof-window.js";
import { hasMdxFiles, loadMdxEsmReader, pageExtensionsIncludeMdx } from "./utils/mdx-scan.js";
import { scanPublicFileRoutes, scanPublicFiles } from "./utils/public-routes.js";
import { publicFileRouteKey } from "./utils/public-file-path.js";
import {
  methodNotAllowedResponse,
  notFoundStaticAssetResponse,
} from "./server/http-error-responses.js";
import {
  getDevStaticFileServerStorage,
  serveDevPublicFile,
} from "./server/dev-static-file-server.js";
import type { DevStaticFileServer } from "./server/dev-static-file-signal.js";
import type { Options as VitePluginReactOptions } from "@vitejs/plugin-react";
import MagicString from "magic-string";
import path, { toSlash } from "pathslash";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { getPagesPreviewModeId } from "./server/pages-preview.js";
import commonjs from "vite-plugin-commonjs";
import { createIgnoreDynamicRequestsPlugin } from "./plugins/ignore-dynamic-requests.js";
import { createTransformCache } from "./plugins/transform-cache.js";
import {
  createTransformOffloadPlugin,
  runPureTransform,
  type PureTransformOutput,
} from "./plugins/transform-offload.js";
import { buildDiscardsSourcemap, omitUnusedBuildSourcemap } from "./plugins/transform-result.js";
import {
  GENERATE_STATIC_PARAMS_CANDIDATE_RE,
  injectEmptyGenerateStaticParamsErrorFactory,
} from "./plugins/empty-generate-static-params.js";
import { mapMaybePromise } from "./utils/promise.js";
import { setStrictRouteMatching } from "./routing/app-route-graph.js";
import { assertParallelRouteDefaults } from "./routing/missing-parallel-route-default.js";
import {
  combineStrictRouteMatchingErrors,
  findStrictRouteMatchingErrors,
  STRICT_ROUTE_MATCHING_DEFAULT_WARNING,
} from "./routing/strict-route-matching-check.js";
import { reportNextBuildError } from "./build/build-error-report.js";
import { findMetadataImageProcessingError } from "./server/metadata-route-build-data.js";
import { createPureCssChunkPreloadsPlugin } from "./plugins/pure-css-chunk-preloads.js";
import { isReactServerEnvironment, isServerEnvironment } from "./plugins/environment.js";
import {
  BUILD_VALUES_MODULE,
  buildValuesModuleSource,
  createBuildValueDefines,
  DRAFT_MODE_SECRET_REFERENCE,
  importBuildValues,
  PRERENDER_SECRET_REFERENCE,
} from "./build/build-values-module.js";
import {
  claimViteCliBuildInvocation,
  getViteCliCommand,
  getViteCliInvocation,
  isViteCliConfigFile,
} from "./utils/vite-cli-invocation.js";
import { warnNonStandardNodeEnv } from "./utils/non-standard-node-env.js";
import { resolvePluginReactPath } from "./utils/plugin-react-version.js";
import { assertPluginRscVersion } from "./utils/plugin-rsc-version.js";
import {
  getReactUpgradeDeps,
  reactViewTransitionExports,
  type ViewTransitionApiName,
  reactUpgradeRequiredMessage,
} from "./utils/react-version.js";
import {
  canonicalizeFilePath,
  isPathInside,
  isPathInsideOrEqual,
  NODE_MODULES_PATH_RE,
  stripJsExtension,
  stripViteModuleQuery,
} from "./utils/path.js";
import {
  assertSupportedViteVersion,
  getDepOptimizeNodeEnvOptions,
  serializeViteDefine,
} from "./utils/vite-version.js";
import {
  normalizeVinextPrerenderConfig,
  VINEXT_PRERENDER_CONFIG_PLUGIN_PROPERTY,
  VINEXT_ROUTE_ROOT_CONFIG_PLUGIN_PROPERTY,
  type VinextPrerenderConfig,
} from "./config/prerender.js";

const PAGES_CLOUDFLARE_WORKER_OPTIMIZE_DEPS_EXCLUDE = Object.freeze([
  "vinext/server/fetch-handler",
  "vinext/server/pages-router-entry",
]);

const PAGES_CLOUDFLARE_WORKER_OPTIMIZE_DEPS_INCLUDE = Object.freeze([
  "react",
  "react-dom",
  "react-dom/server.edge",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
]);

// The builds react-dom's "./server" and "./static" entries resolve to, by
// condition in the order its exports map (React 19.3.1) tries them, and
// without a match. The Flight server is paired with the Fizz entry of the same
// name: where that is React's Node build, so is the Flight server.
const REACT_DOM_BUILDS = {
  server: {
    conditions: [
      ["workerd", "edge"],
      ["bun", "bun"],
      ["deno", "node"],
      ["worker", "browser"],
      ["node", "node"],
      ["edge-light", "edge"],
      ["browser", "browser"],
    ],
    fallback: "node",
  },
  static: {
    conditions: [
      ["workerd", "edge"],
      ["deno", "browser"],
      ["worker", "browser"],
      ["node", "node"],
      ["edge-light", "edge"],
      ["browser", "browser"],
    ],
    fallback: "node",
  },
} as const;

// plugin-rsc imports the edge build of its vendored Flight server, or of an
// installed react-server-dom-webpack, and pre-bundles it by these specifiers.
const REACT_SERVER_DOM_EDGE_ENTRY =
  /^((?:@vitejs\/plugin-rsc\/vendor\/react-server-dom|react-server-dom-webpack)\/(server|static))\.edge$/;

/**
 * The conditions `react-dom/server` or `react-dom/static` resolves with: the
 * SSR environment's, where Fizz renders, falling back to the environment's
 * own when there is no SSR environment. Where the SSR environment
 * externalizes the entry, the server runtime resolves it with its own
 * conditions: the SSR environment's `externalConditions`, which Vite says the
 * server should run with. Vite's default names no runtime, so the one
 * building stands in for it.
 */
function fizzConditions(
  config: Pick<ResolvedConfig, "environments">,
  environmentConditions: readonly string[],
  entry: keyof typeof REACT_DOM_BUILDS,
): readonly string[] {
  const ssr = config.environments.ssr?.resolve;
  if (!ssr) return environmentConditions;
  const external = ssr.external;
  if (
    external === true ||
    (Array.isArray(external) &&
      (external.includes("react-dom") || external.includes(`react-dom/${entry}`)))
  ) {
    const target = ssr.externalConditions;
    if (
      target.length !== defaultExternalConditions.length ||
      target.some((condition, index) => condition !== defaultExternalConditions[index])
    ) {
      return target;
    }
    if (process.versions.bun) return ["bun", "node"];
    if (process.versions.deno) return ["deno", "node"];
    return ["node"];
  }
  return ssr.conditions;
}

/**
 * The Node build of the Flight server entry `id`, if Fizz's is Node too.
 * `conditionsOf` gives the conditions react-dom's entry of the same name
 * resolves with.
 */
function reactServerDomNodeEntry(
  id: string,
  conditionsOf: (entry: keyof typeof REACT_DOM_BUILDS) => readonly string[],
): string | undefined {
  const match = REACT_SERVER_DOM_EDGE_ENTRY.exec(id);
  if (!match) return undefined;
  const entry = match[2] as keyof typeof REACT_DOM_BUILDS;
  const builds = REACT_DOM_BUILDS[entry];
  const conditions = conditionsOf(entry);
  const build =
    builds.conditions.find(([condition]) => conditions.includes(condition))?.[1] ?? builds.fallback;
  return build === "node" ? `${match[1]}.node` : undefined;
}

// vinext's cache runtime lazily imports plugin-rsc's React serializer, and the
// next/image shim imports @unpic/react and ipaddr.js. The Worker scan never
// crawls vinext's own server modules, so without these the optimizer discovers
// them while the Worker entry is loading and rewrites the deps directory
// mid-import. Nested through vinext because apps need not depend on them
// directly (plugin-rsc is an optional peer).
const PAGES_CLOUDFLARE_WORKER_OPTIONAL_OPTIMIZE_DEPS_INCLUDE = Object.freeze([
  "use-sync-external-store/with-selector",
  "vinext > @vitejs/plugin-rsc/react/rsc",
  "vinext > @unpic/react",
  "vinext > ipaddr.js",
]);

// The App Router Worker's request path loads vinext's image server modules
// (server/image-optimization, worker-remote-image), which import the
// image-config shim and through it ipaddr.js. The shims stay out of the
// optimizer and the Worker scan never crawls vinext's server modules, so on a
// cold start the first request discovered ipaddr.js, re-optimized the rsc
// deps and reloaded while workerd was still importing the old deps files
// ("The file does not exist at .../deps_rsc/react.react-server-*.js"), and
// that request hung. Nested through vinext: apps need not depend on it.
const APP_CLOUDFLARE_WORKER_OPTIONAL_OPTIMIZE_DEPS_INCLUDE = Object.freeze(["vinext > ipaddr.js"]);

// In dev, @vitejs/plugin-rsc can serve "use client" modules nested inside a
// package straight from node_modules, and Vite does not discover new deps from
// imports in those files. ESM packages commonly import this CommonJS-only
// package, which would then reach the browser without named exports. Vite
// reuses pre-bundled deps by exact specifier, so list each published spelling.
const APP_CLIENT_OPTIONAL_OPTIMIZE_DEPS_INCLUDE = Object.freeze([
  "use-sync-external-store/shim",
  "use-sync-external-store/shim/index.js",
  "use-sync-external-store/shim/with-selector",
  "use-sync-external-store/shim/with-selector.js",
  "use-sync-external-store/with-selector",
  "use-sync-external-store/with-selector.js",
]);

// The third-party imports of vinext's client shims. App Router apps keep the
// shims out of the optimizer (see shimOptimizeDepsExclude), so the dependency
// scan never crawls them. An installed vinext serves them raw from node_modules, and Vite does not
// pre-bundle the bare imports of files inside node_modules: ipaddr.js is
// CommonJS-only and would reach the browser without its default export. A
// linked vinext lives outside node_modules, so Vite would discover these on
// the first request that renders next/image or next/web-vitals and reload.
const CLIENT_OPTIONAL_OPTIMIZE_DEPS_INCLUDE = Object.freeze([
  "vinext > @unpic/react",
  "vinext > ipaddr.js",
  "vinext > web-vitals",
]);

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const RSC_ENVIRONMENTS = new Set(["rsc", "ssr", "client"]);
const VINEXT_GENERATED_DIR_RE = /(?:^|[/\\])\.vinext(?:[/\\]|$)/;

const FORWARDED_MIDDLEWARE_CONTEXT_HEADERS: ReadonlySet<string> = new Set([VINEXT_MW_CTX_HEADER]);
const STRIPPED_INTERNAL_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  ...INTERNAL_HEADERS,
  ...VINEXT_INTERNAL_HEADERS,
]);

// The App Router only ever sees the forwarded middleware context the hybrid
// Pages handler attached.
function removeForwardedMiddlewareContext(req: import("node:http").IncomingMessage): void {
  removeRequestHeaders(req, FORWARDED_MIDDLEWARE_CONTEXT_HEADERS);
}

function setForwardedMiddlewareContext(
  req: import("node:http").IncomingMessage,
  key: string,
  context: string,
): void {
  removeForwardedMiddlewareContext(req);
  const value = sealForwardedMiddlewareContext(key, context);
  req.headers[VINEXT_MW_CTX_HEADER] = value;
  req.rawHeaders.push(VINEXT_MW_CTX_HEADER, value);
}

function scopeRscPlugin(plugin: Plugin): Plugin {
  const applyToEnvironment = plugin.applyToEnvironment;
  return {
    ...plugin,
    applyToEnvironment(environment) {
      if (!RSC_ENVIRONMENTS.has(environment.name)) return false;
      return applyToEnvironment?.(environment) ?? true;
    },
  };
}

// Static imports run before the body of vite.config.*, which preserves the
// previous CLI contract that project dotenv values are available while that
// config is evaluated. The plugin hook loads again later for custom envDir.
const earlyViteCliInvocation = getViteCliInvocation();
// Like `next dev`, `next build` and `next start` (bin/next.ts), warn about the
// NODE_ENV the user set before a default fills it in. `vinext dev` and
// `vinext build` reach here through the Vite CLI with that NODE_ENV untouched;
// `vite preview` serves a build, so it is checked as `next start` is.
{
  const earlyViteCliCommand = getViteCliCommand();
  if (earlyViteCliCommand) {
    warnNonStandardNodeEnv(earlyViteCliCommand === "preview" ? "start" : earlyViteCliCommand);
  }
}
// The directory the early pass loaded, so the config hook can replace its
// values when Vite's resolved envDir is another directory.
let earlyDotenv: { dir: string } | undefined;
// Whether a config hook has loaded dotenv in this process, so a dev server
// restart replaces what was loaded.
let configHookLoadedDotenv = false;
const viteCliBuildConfigNodeEnv =
  earlyViteCliInvocation?.command === "build" && process.env.NODE_ENV === "test"
    ? "test"
    : undefined;
if (earlyViteCliInvocation) {
  if (!process.env.NODE_ENV) {
    Reflect.set(
      process.env,
      "NODE_ENV",
      earlyViteCliInvocation.command === "build"
        ? (viteCliBuildConfigNodeEnv ?? "production")
        : earlyViteCliInvocation.mode === "test"
          ? "test"
          : "development",
    );
  }
  loadDotenv({ root: earlyViteCliInvocation.root, mode: earlyViteCliInvocation.mode });
  earlyDotenv = { dir: path.resolve(earlyViteCliInvocation.root) };
}

// Install the process-level error backstop at module load.
// Vite plugin lifecycle hooks (config / configureServer) proved
// timing-fragile in vite-plus — install was silently skipped,
// confirmed via VINEXT_DEBUG_SOCKET_ERRORS=1. Skips Vitest workers
// via env-var gate; bypasses during prerender via fire-time
// VINEXT_PRERENDER check. See socket-error-backstop.ts.
installSocketErrorBackstop();

type ASTNode = ESTree.Program["body"][number]["parent"];

// In dev, `server-only` imports that only Vite's dependency scan reaches
// resolve to this virtual module, which fails when loaded. The importer path
// follows the prefix.
const INVALID_SERVER_ONLY_ID_PREFIX = "\0vinext:invalid-server-only:";
const INVALID_SERVER_ONLY_ID_RE = /^\0vinext:invalid-server-only:/;

function createServerOnlyClientImportError(importer: string | undefined): Error {
  return new Error(
    `You're importing a module that depends on "server-only". This API is only available in Server Components in the App Router, but ${importer || "this module"} is reachable from a client bundle.`,
  );
}

function hasServerOnlyMarkerImport(code: string): boolean {
  if (!code.includes("server-only")) return false;

  const record = parseModuleRecord(code, "js");
  if (!record) return false;
  if (record.staticImports.some((statement) => statement.moduleRequest.value === "server-only")) {
    return true;
  }

  // The module record only lists ESM imports, so `require("server-only")`
  // still needs the full AST.
  if (!code.includes("require")) return false;

  let ast: ESTree.Program;
  try {
    ast = parseProgram(code);
  } catch {
    return false;
  }

  function walk(node: ASTNode | ASTNode[] | null | undefined): boolean {
    if (!node) return false;
    if (Array.isArray(node)) return node.some((child) => walk(child));
    if (typeof node !== "object") return false;

    if (node.type === "CallExpression") {
      const call = node as ASTNode & {
        callee?: { type?: string; name?: string };
        arguments?: Array<{ type?: string; value?: unknown }>;
      };
      if (
        call.callee?.type === "Identifier" &&
        call.callee.name === "require" &&
        call.arguments?.[0]?.type === "Literal" &&
        call.arguments[0].value === "server-only"
      ) {
        return true;
      }
    }

    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "parent") {
        continue;
      }
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        if (value.some((child) => child && typeof child === "object" && walk(child as ASTNode))) {
          return true;
        }
      } else if (value && typeof value === "object" && "type" in value) {
        if (walk(value as ASTNode)) return true;
      }
    }

    return false;
  }

  return walk(ast.body);
}

const __dirname = import.meta.dirname;
type VitePluginReactModule = typeof import("@vitejs/plugin-react");

function resolveOptionalDependency(projectRoot: string, specifier: string): string | null {
  try {
    const projectRequire = createRequire(path.join(projectRoot, "package.json"));
    return projectRequire.resolve(specifier);
  } catch {}

  try {
    const selfRequire = createRequire(import.meta.url);
    return selfRequire.resolve(specifier);
  } catch {}

  return null;
}

function resolveShimModulePath(shimsDir: string, moduleName: string): string {
  // Source checkouts only ship TypeScript shims, while built packages only ship
  // JavaScript. Check .ts first to avoid an extra stat in development.
  const candidates = [".ts", ".tsx", ".js"];
  for (const ext of candidates) {
    const candidate = path.join(shimsDir, `${moduleName}${ext}`);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(shimsDir, `${moduleName}.js`);
}

// @vercel/og 1.x only runs after vinext:og-harfbuzz patches its bundled
// HarfBuzz glue, so Node server environments must transform it even when the
// user externalizes every dependency with `ssr.external: true`. A `noExternal`
// entry takes precedence over `external: true` in Vite.
const PATCHED_SERVER_PACKAGES = ["@vercel/og"];

function isVercelOgImport(id: string): boolean {
  return id === "@vercel/og" || id === "@vercel/og.js";
}

function isVinextOgShimImporter(importer: string | undefined): boolean {
  if (!importer) return false;
  const cleanImporter = (importer.startsWith(VIRTUAL_PREFIX) ? importer.slice(1) : importer).split(
    "?",
  )[0];
  const normalizedImporter = toSlash(cleanImporter);
  return (
    normalizedImporter.endsWith("/shims/og.tsx") ||
    normalizedImporter.endsWith("/shims/og.js") ||
    normalizedImporter.endsWith("/dist/shims/og.js")
  );
}

function toRelativeFileEntry(root: string, absPath: string): string {
  return path.relative(root, absPath);
}

const DEV_PAGES_CLIENT_ENTRY = "/@id/__x00__virtual:vinext-client-entry";
const STYLESHEET_IMPORT_RE = /\.(?:css|scss|sass)$/i;
const STYLESHEET_FILE_RE = /\.(?:css|scss|sass)$/i;
const SCRIPT_IMPORT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const GLOBAL_NOT_FOUND_CSS_QUERY = "?vinext-global-not-found-css";

type ResolveFromImporter = (
  id: string,
  importer?: string,
  options?: { skipSelf?: boolean },
) => Promise<{ id: string } | null | undefined>;

type MagicStringTransformResult = {
  code: string;
  map: ReturnType<MagicString["generateMap"]>;
};

function toMagicStringTransformResult(output: MagicString): MagicStringTransformResult {
  return {
    code: output.toString(),
    map: output.generateMap({ hires: "boundary" }),
  };
}

function parserLanguageForScript(id: string): "ts" | "tsx" {
  const cleanId = stripViteModuleQuery(id).toLowerCase();
  return cleanId.endsWith(".ts") || cleanId.endsWith(".mts") || cleanId.endsWith(".cts")
    ? "ts"
    : "tsx";
}

function isStylesheetSpecifier(specifier: string): boolean {
  if (specifier.includes("?") || specifier.includes("#")) return false;
  return STYLESHEET_IMPORT_RE.test(specifier.toLowerCase());
}

function isMdxModuleId(id: string): boolean {
  return stripViteModuleQuery(id).toLowerCase().endsWith(".mdx");
}

function isolateMdxStylesheetImports(code: string): MagicStringTransformResult | null {
  const importRe = /(^|[;\n])(\s*import\s*)(["'])([^"'\n;]+)(\3)/g;
  let output: MagicString | null = null;
  for (const match of code.matchAll(importRe)) {
    const specifier = match[4];
    if (!isStylesheetSpecifier(specifier)) continue;

    const specifierStart = match.index! + match[1].length + match[2].length + match[3].length;
    const specifierEnd = specifierStart + specifier.length;
    output ??= new MagicString(code);
    output.overwrite(specifierStart, specifierEnd, specifier + GLOBAL_NOT_FOUND_CSS_QUERY);
  }
  return output ? toMagicStringTransformResult(output) : null;
}

function isolateGlobalNotFoundStylesheetImports(
  code: string,
  id: string,
): MagicStringTransformResult | null {
  if (isMdxModuleId(id)) {
    return isolateMdxStylesheetImports(code);
  }

  const record = parseModuleRecord(code, parserLanguageForScript(id));
  if (!record) return null;

  let output: MagicString | null = null;
  for (const statement of record.staticImports) {
    if (statement.entries.length > 0 || isTypeOnlyImport(code, statement)) continue;
    const source = statement.moduleRequest;
    if (hasImportAttributes(code, source.end, statement.end)) continue;
    if (!isStylesheetSpecifier(source.value)) continue;

    output ??= new MagicString(code);
    output.overwrite(
      source.start,
      source.end,
      JSON.stringify(source.value + GLOBAL_NOT_FOUND_CSS_QUERY),
    );
  }

  return output ? toMagicStringTransformResult(output) : null;
}

function isScriptModuleId(id: string): boolean {
  return SCRIPT_IMPORT_RE.test(stripViteModuleQuery(id).toLowerCase());
}

function commonjsTransformFilter(
  id: string,
  transformProjectLocalCommonJs = false,
  transformBundledDependencies = false,
  isBundledCommonJsDependency: (id: string) => boolean = () => false,
): boolean | undefined {
  const cleanId = toSlash(stripViteModuleQuery(id));
  if (isConditionalRequireScriptModuleId(cleanId)) return true;
  if (transformBundledDependencies && isBundledCommonJsDependency(cleanId)) return true;
  if (/\.c[jt]s$/i.test(cleanId) && !cleanId.includes("node_modules")) {
    return transformProjectLocalCommonJs;
  }
  return undefined;
}

// Matches `export {}`, which may be an `export {} from "x"` re-export. oxc's
// module record omits those, but they still load `x`.
const EMPTY_EXPORT_PRESCAN = new RegExp(
  String.raw`\bexport${TRIVIA_PATTERN}*\{${TRIVIA_PATTERN}*\}`,
);

/**
 * Sources of a module's static imports and re-exports, in source order.
 * Type-only declarations and declarations with import attributes are skipped.
 */
function runtimeStaticDependencySpecifiers(
  code: string,
  record: ModuleRecord,
  lang: ReturnType<typeof parserLanguageForScript>,
): string[] {
  const dependencies: Array<{ start: number; specifier: string }> = [];
  for (const statement of record.staticImports) {
    if (isTypeOnlyImport(code, statement)) continue;
    if (hasImportAttributes(code, statement.moduleRequest.end, statement.end)) continue;
    dependencies.push({ start: statement.start, specifier: statement.moduleRequest.value });
  }
  for (const statement of record.staticExports) {
    const source = statement.entries[0]?.moduleRequest;
    if (!source || statement.entries.every((entry) => entry.isType)) continue;
    if (hasImportAttributes(code, source.end, statement.end)) continue;
    dependencies.push({ start: statement.start, specifier: source.value });
  }
  if (EMPTY_EXPORT_PRESCAN.test(code)) {
    let program: ESTree.Program | null = null;
    try {
      program = parseProgram(code, { lang });
    } catch {}
    for (const statement of program?.body ?? []) {
      if (statement.type !== "ExportNamedDeclaration" || !statement.source) continue;
      if (statement.specifiers.length > 0 || statement.exportKind === "type") continue;
      if (statement.attributes.length > 0) continue;
      dependencies.push({ start: statement.start, specifier: statement.source.value });
    }
  }
  return dependencies.sort((a, b) => a.start - b.start).map(({ specifier }) => specifier);
}

function resolvedStylesheetToDevManifestAsset(root: string, resolvedId: string): string | null {
  const cleanId = stripViteModuleQuery(resolvedId);
  if (!path.isAbsolute(cleanId)) return null;

  const rootForRelative = tryRealpathSync(root) ?? root;
  const fileForRelative = tryRealpathSync(cleanId) ?? cleanId;
  const relativePath = path.relative(rootForRelative, fileForRelative);
  if (relativePath !== "" && !relativePath.startsWith("..") && !path.isAbsolute(relativePath)) {
    return relativePath;
  }

  const normalized = toSlash(cleanId);
  return `@fs/${normalized.replace(/^\/+/, "")}`;
}

async function collectDevPagesAppStylesheetAssets(
  appFilePath: string,
  getModuleDependencies: (modulePath: string) => Promise<DevPagesModuleDependency[]>,
): Promise<string[]> {
  const stylesheetAssets: string[] = [];
  const seenAssets = new Set<string>();
  const seenModules = new Set<string>();

  async function visitModule(modulePath: string): Promise<void> {
    if (seenModules.has(modulePath)) return;
    seenModules.add(modulePath);

    for (const dependency of await getModuleDependencies(modulePath)) {
      if (dependency.type === "stylesheet") {
        if (seenAssets.has(dependency.asset)) continue;
        seenAssets.add(dependency.asset);
        stylesheetAssets.push(dependency.asset);
      } else {
        await visitModule(dependency.id);
      }
    }
  }

  await visitModule(appFilePath);
  return stylesheetAssets;
}

type DevPagesModuleDependency =
  | { type: "stylesheet"; asset: string }
  | { type: "script"; id: string };

function createDevPagesModuleDependencyReader(
  root: string,
  resolve: ResolveFromImporter,
  store: ModuleDependencyStore<DevPagesModuleDependency>,
) {
  return createModuleDependencyCache((modulePath) =>
    store.read(modulePath, collectModuleDependencies),
  );

  async function collectModuleDependencies(
    modulePath: string,
  ): Promise<ModuleDependencyEntry<DevPagesModuleDependency>> {
    const dependencies: DevPagesModuleDependency[] = [];
    const entry = { dependencies, resolvedFiles: [] as string[], cacheable: true };
    const cleanModulePath = stripViteModuleQuery(modulePath);
    if (!path.isAbsolute(cleanModulePath) || !fs.existsSync(cleanModulePath)) return entry;

    let code: string;
    try {
      code = fs.readFileSync(cleanModulePath, "utf-8");
    } catch {
      return { ...entry, cacheable: false };
    }
    const record = parseModuleRecord(code, parserLanguageForScript(cleanModulePath));
    if (!record) return entry;

    for (const specifier of runtimeStaticDependencySpecifiers(
      code,
      record,
      parserLanguageForScript(cleanModulePath),
    )) {
      // The reader runs inside vinext:config's load hook. Keep vinext's own
      // resolveId in the chain so shimmed specifiers such as next/navigation
      // resolve to the shim instead of real Next.js, which the Worker dep
      // optimizer would otherwise discover and re-bundle during startup.
      const resolved = await resolve(specifier, cleanModulePath, { skipSelf: false });
      if (!resolved?.id) {
        entry.cacheable = false;
        continue;
      }
      entry.resolvedFiles.push(stripViteModuleQuery(resolved.id));

      if (isStylesheetSpecifier(specifier) || isStylesheetSpecifier(resolved.id)) {
        const asset = resolvedStylesheetToDevManifestAsset(root, resolved.id);
        if (asset) dependencies.push({ type: "stylesheet", asset });
      } else if (
        !specifier.includes("?") &&
        !specifier.includes("#") &&
        isScriptModuleId(resolved.id)
      ) {
        dependencies.push({ type: "script", id: resolved.id });
      }
    }
    return entry;
  }
}

const TSCONFIG_FILES = ["tsconfig.json", "jsconfig.json"];
const CONFIG_DIR_TEMPLATE = "${configDir}";

function resolveTsconfigPathCandidate(candidate: string): string | null {
  const candidates = candidate.endsWith(".json")
    ? [candidate]
    : [candidate, `${candidate}.json`, path.join(candidate, "tsconfig.json")];

  for (const item of candidates) {
    if (fs.existsSync(item) && fs.statSync(item).isFile()) {
      return item;
    }
  }

  return null;
}

/**
 * Normalize a tsconfig `extends` field into a list of specifier strings.
 *
 * TypeScript 5.0+ allows `extends` to be either a string or an array of
 * strings. Matches Next.js's handling in
 * packages/next/src/build/next-config-ts/transpile-config.ts, where parents
 * are iterated in order and later entries override earlier ones.
 */
function normalizeTsconfigExtends(extendsField: unknown): string[] {
  if (typeof extendsField === "string") return [extendsField];
  if (Array.isArray(extendsField)) {
    return extendsField.filter((value): value is string => typeof value === "string");
  }
  return [];
}

function resolveTsconfigExtends(configPath: string, specifier: string): string | null {
  const fromDir = path.dirname(configPath);
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("\\")) {
    return resolveTsconfigPathCandidate(path.resolve(fromDir, specifier));
  }

  const requireFromConfig = createRequire(configPath);
  const candidates = [specifier, `${specifier}.json`, path.join(specifier, "tsconfig.json")];

  for (const item of candidates) {
    try {
      return requireFromConfig.resolve(item);
    } catch {}
  }

  return null;
}

// A later `paths` target of a key: `prefix` + the `*` match + `suffix`, or a
// fixed path (a target without `*`, which ignores the match).
type TsconfigPathFallback = { prefix: string; suffix: string } | { fixed: string };

type MaterializedTsconfigPathAliases = {
  // Trailing `/*` patterns, keyed by prefix: match the prefix and paths below it.
  vite: Record<string, string>;
  // Keys without `*`: TypeScript matches them only against the exact specifier.
  viteExact: Record<string, string>;
  // Later targets of a `vite` / `viteExact` key, tried in order when its
  // replacement doesn't resolve.
  viteFallbacks: Record<string, TsconfigPathFallback[]>;
  viteExactFallbacks: Record<string, TsconfigPathFallback[]>;
  // `vite` / `viteExact`-shaped keys whose every target is a declaration file.
  // Like Next.js they still win key selection over broader keys, but no target
  // replaces the specifier, so it resolves as written.
  vitePassThrough: string[];
  viteExactPassThrough: string[];
  sass: SassTsconfigPathAlias[];
  // Every `paths` key the config (or its `extends` chain) declares, including
  // keys that materialize nothing, so a child key replaces an inherited one.
  declaredKeys: string[];
};

function emptyTsconfigPathAliases(): MaterializedTsconfigPathAliases {
  return {
    vite: {},
    viteExact: {},
    viteFallbacks: {},
    viteExactFallbacks: {},
    vitePassThrough: [],
    viteExactPassThrough: [],
    sass: [],
    declaredKeys: [],
  };
}

function mergeSassTsconfigPathAliases(
  ...groups: readonly (readonly SassTsconfigPathAlias[])[]
): SassTsconfigPathAlias[] {
  const merged = new Map<string, SassTsconfigPathAlias>();
  for (const group of groups) {
    for (const alias of group) {
      merged.set(alias.find, alias);
    }
  }
  return [...merged.values()];
}

// The `prefix/*` form Vite aliases can represent.
function isTrailingWildcardPattern(value: string): boolean {
  return value.length > 2 && value.endsWith("/*") && value.indexOf("*") === value.length - 1;
}

function toTsconfigPathFallback(
  target: string,
  baseUrl: string,
  projectRoot: string,
): TsconfigPathFallback {
  const star = target.indexOf("*");
  if (star < 0) {
    return { fixed: toViteAliasReplacement(path.resolve(baseUrl, target), projectRoot) };
  }
  const head = target.slice(0, star);
  // path.resolve drops the trailing separator the `*` match follows.
  const resolvedHead = toViteAliasReplacement(path.resolve(baseUrl, head || "."), projectRoot);
  return {
    prefix: head === "" || head.endsWith("/") ? `${resolvedHead}/` : resolvedHead,
    suffix: target.slice(star + 1),
  };
}

function hasZeroOrOneAsterisk(value: string): boolean {
  const first = value.indexOf("*");
  return first < 0 || first === value.lastIndexOf("*");
}

function materializeTsconfigPathAliases(
  pathsConfig: Record<string, unknown>,
  baseUrl: string,
  projectRoot: string,
): MaterializedTsconfigPathAliases {
  const vite: Record<string, string> = {};
  const viteExact: Record<string, string> = {};
  const viteFallbacks: Record<string, TsconfigPathFallback[]> = {};
  const viteExactFallbacks: Record<string, TsconfigPathFallback[]> = {};
  const vitePassThrough: string[] = [];
  const viteExactPassThrough: string[] = [];
  const sass: SassTsconfigPathAlias[] = [];

  for (const [find, rawTargets] of Object.entries(pathsConfig)) {
    // Next.js never resolves a `paths` target to a declaration file
    // (Turbopack's turbopack-resolve/src/typescript.rs drops them; webpack's
    // jsconfig-paths-plugin.ts skips them).
    // Targets are user paths, which may use native separators on Windows.
    const declaredTargets = (
      Array.isArray(rawTargets)
        ? rawTargets.filter((value): value is string => typeof value === "string")
        : typeof rawTargets === "string"
          ? [rawTargets]
          : []
    ).map((target) => toSlash(target));
    const targets = declaredTargets.filter((target) => !target.endsWith(".d.ts"));
    if (targets.length === 0) {
      // Next.js selects the key before dropping its declaration targets, so a
      // broader key never handles the specifier (webpack's
      // jsconfig-paths-plugin.ts then resolves it as written).
      if (declaredTargets.length > 0) {
        if (!find.includes("*")) viteExactPassThrough.push(find);
        else if (isTrailingWildcardPattern(find)) vitePassThrough.push(find.slice(0, -2));
        if (find.length > 0 && hasZeroOrOneAsterisk(find)) sass.push({ find, replacements: [] });
      }
      continue;
    }

    // Sass can preserve the full TypeScript path-mapping contract: exact keys,
    // one `*` anywhere in a pattern, and ordered replacement fallbacks.
    if (find.length > 0 && hasZeroOrOneAsterisk(find)) {
      const findHasStar = find.includes("*");
      const replacements = targets
        .filter(
          (target) =>
            target.length > 0 &&
            hasZeroOrOneAsterisk(target) &&
            (findHasStar || !target.includes("*")),
        )
        .map((target) => path.resolve(baseUrl, target));
      if (replacements.length > 0) sass.push({ find, replacements });
    }

    // Vite aliases can only represent exact mappings and the common trailing
    // `/*` prefix form. The first target becomes the alias replacement, and
    // every later target becomes an ordered fallback: Next.js tries each target
    // in order and uses the first that resolves. Sass uses the richer
    // representation above.
    const target = targets[0]!;

    if (find.includes("*") || target.includes("*")) {
      if (!isTrailingWildcardPattern(find) || !isTrailingWildcardPattern(target)) continue;

      const aliasKey = find.slice(0, -2);
      vite[aliasKey] = toViteAliasReplacement(
        path.resolve(baseUrl, target.slice(0, -2)),
        projectRoot,
      );
      // Like the `*` key, a target substitutes the match only where it has a
      // `*` itself, so fixed targets stay in order too.
      const fallbacks = targets
        .slice(1)
        .map((value) => toTsconfigPathFallback(value, baseUrl, projectRoot));
      if (fallbacks.length > 0) viteFallbacks[aliasKey] = fallbacks;
      continue;
    }

    // An exact key has no `*` match, so its targets are fixed paths (a literal
    // `*` in one stays as written).
    viteExact[find] = toViteAliasReplacement(path.resolve(baseUrl, target), projectRoot);
    const fallbacks = targets.slice(1).map((value) => ({
      fixed: toViteAliasReplacement(path.resolve(baseUrl, value), projectRoot),
    }));
    if (fallbacks.length > 0) viteExactFallbacks[find] = fallbacks;
  }

  return {
    vite,
    viteExact,
    viteFallbacks,
    viteExactFallbacks,
    vitePassThrough,
    viteExactPassThrough,
    sass,
    declaredKeys: Object.keys(pathsConfig),
  };
}

function toViteAliasReplacement(absolutePath: string, projectRoot: string): string {
  const normalizedPath = toSlash(absolutePath);
  const rootCandidates = new Set<string>([projectRoot]);
  const realRoot = tryRealpathSync(projectRoot);
  if (realRoot) rootCandidates.add(realRoot);

  const pathCandidates = new Set<string>([absolutePath]);
  const realPath = tryRealpathSync(absolutePath);
  if (realPath) pathCandidates.add(realPath);

  for (const rootCandidate of rootCandidates) {
    for (const pathCandidate of pathCandidates) {
      if (pathCandidate === rootCandidate) {
        return normalizedPath;
      }
      const relativeId = relativeWithinRoot(rootCandidate, pathCandidate);
      if (relativeId) return "/" + relativeId;
    }
  }

  return normalizedPath;
}

function resolveSwcHelpersAlias(root: string): string | undefined {
  const rootRequire = createRequire(path.join(root, "package.json"));
  const resolvers: NodeRequire[] = [];

  try {
    const nextPackageJson = rootRequire.resolve("next/package.json");
    const realNextPackageJson = tryRealpathSync(nextPackageJson) ?? nextPackageJson;
    resolvers.push(createRequire(realNextPackageJson));
  } catch {
    // Apps can use vinext without keeping next installed at runtime.
  }

  resolvers.push(rootRequire, createRequire(import.meta.url));

  for (const resolver of resolvers) {
    try {
      const packageJsonPath = resolver.resolve("@swc/helpers/package.json");
      return path.join(path.dirname(packageJsonPath), "_");
    } catch {
      // Try the next package-resolution context.
    }
  }

  return undefined;
}

function loadTsconfigPathAliases(
  configPath: string,
  projectRoot: string,
  activeConfigs = new Set<string>(),
  // The directory of the config the chain starts from, which `${configDir}`
  // stands for (TypeScript 5.5).
  rootConfigDir?: string,
): MaterializedTsconfigPathAliases {
  const normalizedPath = tryRealpathSync(configPath) ?? configPath;
  // `activeConfigs` holds only the configs on the current `extends` chain, so
  // it breaks cycles while a config shared by several parents (`[B, C]` both
  // extending `D`) is still applied through each of them.
  if (activeConfigs.has(normalizedPath)) return emptyTsconfigPathAliases();
  activeConfigs.add(normalizedPath);
  try {
    return readTsconfigPathAliases(
      normalizedPath,
      projectRoot,
      activeConfigs,
      rootConfigDir ?? path.dirname(normalizedPath),
    );
  } finally {
    activeConfigs.delete(normalizedPath);
  }
}

function readTsconfigPathAliases(
  normalizedPath: string,
  projectRoot: string,
  activeConfigs: Set<string>,
  rootConfigDir: string,
): MaterializedTsconfigPathAliases {
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = parseStaticObjectLiteral(fs.readFileSync(normalizedPath, "utf-8"));
  } catch {
    return emptyTsconfigPathAliases();
  }
  if (!parsed) return emptyTsconfigPathAliases();

  let aliases = emptyTsconfigPathAliases();
  // `extends` may be a string or (TypeScript 5.0+) an array; iterate parents in
  // order so later entries override earlier ones (matching Next.js).
  for (const extendsSpecifier of normalizeTsconfigExtends(parsed.extends)) {
    const extendedPath = resolveTsconfigExtends(normalizedPath, extendsSpecifier);
    if (extendedPath) {
      const parent = loadTsconfigPathAliases(
        extendedPath,
        projectRoot,
        activeConfigs,
        rootConfigDir,
      );
      aliases = mergeTsconfigPathAliases(aliases, parent);
    }
  }

  const compilerOptions = isRecord(parsed.compilerOptions) ? parsed.compilerOptions : null;
  const pathsConfig =
    compilerOptions && isRecord(compilerOptions.paths) ? compilerOptions.paths : null;
  if (!pathsConfig) return aliases;

  // A leading `${configDir}` in `baseUrl` or a `paths` target is the
  // directory of the config the chain starts from (TypeScript 5.5, which
  // Next.js's lib/typescript/loadTsConfig.ts expands too); the expanded
  // target is absolute, so `baseUrl` no longer applies to it.
  const expandConfigDir = (value: string) =>
    value.startsWith(CONFIG_DIR_TEMPLATE)
      ? path.join(rootConfigDir, value.slice(CONFIG_DIR_TEMPLATE.length))
      : value;
  const baseUrl =
    compilerOptions && typeof compilerOptions.baseUrl === "string" ? compilerOptions.baseUrl : ".";
  const resolvedBaseUrl = path.resolve(path.dirname(normalizedPath), expandConfigDir(baseUrl));
  const expandedPaths = Object.fromEntries(
    Object.entries(pathsConfig).map(([find, targets]) => [
      find,
      Array.isArray(targets)
        ? targets.map((target) => (typeof target === "string" ? expandConfigDir(target) : target))
        : typeof targets === "string"
          ? expandConfigDir(targets)
          : targets,
    ]),
  );

  const own = materializeTsconfigPathAliases(expandedPaths, resolvedBaseUrl, projectRoot);
  return mergeTsconfigPathAliases(aliases, own);
}

function mergeTsconfigPathAliases(
  base: MaterializedTsconfigPathAliases,
  override: MaterializedTsconfigPathAliases,
): MaterializedTsconfigPathAliases {
  // A key `override` declares replaces the inherited key entirely (targets,
  // fallbacks and Sass entry), even when it materializes nothing itself, e.g.
  // when all of its targets are declaration files.
  const declared = new Set(override.declaredKeys);
  const declaredPrefixes = new Set(
    override.declaredKeys.filter(isTrailingWildcardPattern).map((find) => find.slice(0, -2)),
  );
  const withoutKeys = <T>(record: Record<string, T>, keys: ReadonlySet<string>) =>
    Object.fromEntries(Object.entries(record).filter(([find]) => !keys.has(find)));
  return {
    vite: { ...withoutKeys(base.vite, declaredPrefixes), ...override.vite },
    viteExact: { ...withoutKeys(base.viteExact, declared), ...override.viteExact },
    viteFallbacks: {
      ...withoutKeys(base.viteFallbacks, declaredPrefixes),
      ...override.viteFallbacks,
    },
    viteExactFallbacks: {
      ...withoutKeys(base.viteExactFallbacks, declared),
      ...override.viteExactFallbacks,
    },
    vitePassThrough: [
      ...new Set([
        ...base.vitePassThrough.filter((find) => !declaredPrefixes.has(find)),
        ...override.vitePassThrough,
      ]),
    ],
    viteExactPassThrough: [
      ...new Set([
        ...base.viteExactPassThrough.filter((find) => !declared.has(find)),
        ...override.viteExactPassThrough,
      ]),
    ],
    sass: mergeSassTsconfigPathAliases(
      base.sass.filter((alias) => !declared.has(alias.find)),
      override.sass,
    ),
    declaredKeys: [...new Set([...base.declaredKeys, ...override.declaredKeys])],
  };
}

/**
 * Read the vinext package version once at plugin load. Surfaced via
 * `process.env.__NEXT_VERSION` define so `window.next.version` lands a
 * real string instead of the `"vinext"` fallback. Resolved relative to
 * this module's own `package.json`, not the project root.
 *
 * Defaults to `"vinext"` on read failure so a malformed install never
 * breaks the build — only the diagnostic global loses fidelity.
 */
let _vinextVersionCache: string | null = null;
function getVinextVersion(): string {
  if (_vinextVersionCache !== null) return _vinextVersionCache;
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(fs.readFileSync(pkgUrl, "utf-8")) as { version?: unknown };
    _vinextVersionCache = typeof pkg.version === "string" ? pkg.version : "vinext";
  } catch {
    _vinextVersionCache = "vinext";
  }
  return _vinextVersionCache;
}

type UserResolveConfigWithTsconfigPaths = NonNullable<UserConfig["resolve"]> & {
  tsconfigPaths?: boolean;
};

function mergeStringArrayValues(
  value: string | readonly string[] | undefined,
  additions: readonly string[],
): string[] {
  const existing = value === undefined ? [] : Array.isArray(value) ? value : [value];
  return [...new Set([...existing, ...additions])];
}

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_RE, "");
}

function createOptionalOptimizeDepsLogger(logger: Logger, warnings: ReadonlySet<string>): Logger {
  if (warnings.size === 0) return logger;
  // Keep filtering local to this resolved config. The caller may reuse its
  // custom logger for another server with different optimizer requirements.
  return {
    get hasWarned() {
      return logger.hasWarned;
    },
    set hasWarned(value) {
      logger.hasWarned = value;
    },
    info: logger.info.bind(logger),
    warn(msg, options) {
      if (!warnings.has(stripAnsi(msg))) logger.warn(msg, options);
    },
    warnOnce: logger.warnOnce.bind(logger),
    error: logger.error.bind(logger),
    clearScreen: logger.clearScreen.bind(logger),
    hasErrorLogged: logger.hasErrorLogged.bind(logger),
  };
}

// Cache materialized tsconfig/jsconfig aliases so Vite's glob and dynamic-import
// transforms can see them via resolve.alias without re-reading config files per env.
type ResolvedTsconfigPathAliases = MaterializedTsconfigPathAliases;

const _tsconfigAliasCache = new Map<string, ResolvedTsconfigPathAliases>();

/**
 * Order materialized tsconfig path aliases by descending prefix length.
 *
 * TypeScript (and Next.js) match `paths` patterns by longest matched prefix,
 * regardless of declaration order, while Vite's alias plugin picks the first
 * matching entry. Overlapping patterns like `@/*` + `@/public/*` must
 * therefore be materialized longest-first or the general pattern shadows the
 * specific one (`@/public/foo.svg` would resolve into `src/public/`).
 */
function sortTsconfigAliasesBySpecificity(aliases: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(aliases).sort((a, b) => b[0].length - a[0].length));
}

function resolveTsconfigAliases(
  projectRoot: string,
  configuredPath?: string,
  // Re-read the config files instead of using (and then replace) the cache.
  fresh = false,
): ResolvedTsconfigPathAliases {
  const configPath = configuredPath ? path.resolve(projectRoot, configuredPath) : undefined;
  const cacheKey = configPath ?? projectRoot;
  if (!fresh && _tsconfigAliasCache.has(cacheKey)) {
    return _tsconfigAliasCache.get(cacheKey)!;
  }

  let aliases: ResolvedTsconfigPathAliases = emptyTsconfigPathAliases();
  for (const candidate of configPath
    ? [configPath]
    : TSCONFIG_FILES.map((name) => path.join(projectRoot, name))) {
    if (!fs.existsSync(candidate)) continue;
    const materialized = loadTsconfigPathAliases(candidate, projectRoot);
    aliases = {
      ...materialized,
      vite: sortTsconfigAliasesBySpecificity(materialized.vite),
    };
    break;
  }
  // Shims with react-server variants are resolved per environment by
  // vinext's resolveId hook. A tsconfig alias for one of them would apply to
  // every environment and give Server Components the client variant.
  aliases.vite = Object.fromEntries(
    Object.entries(aliases.vite).filter(([find]) => !_reactServerShims.has(find)),
  );
  aliases.viteExact = Object.fromEntries(
    Object.entries(aliases.viteExact).filter(([find]) => !_reactServerShims.has(find)),
  );

  _tsconfigAliasCache.set(cacheKey, aliases);
  return aliases;
}

/**
 * Stylesheet importer contexts as seen by Vite's internal CSS resolvers.
 *
 * Vite resolves CSS `@import`/`composes`/`url()` specifiers through a
 * dedicated resolver container that only runs the alias plugin plus Vite's
 * own resolver — user plugins never participate. The importer is either the
 * stylesheet's own path (sass, CSS modules `composes`, url() rewriting) or a
 * synthetic `<basedir>/*` (postcss-import, less).
 */
const STYLESHEET_IMPORTER_RE = /\.(?:css|scss|sass|less|styl|stylus|pcss|sss)$/i;

function isStylesheetImporter(importer: string | undefined): boolean {
  if (!importer) return false;
  if (importer.endsWith("/*") || importer.endsWith("\\*")) return true;
  return STYLESHEET_IMPORTER_RE.test(stripViteModuleQuery(importer));
}

/**
 * Alias resolver for tsconfig-derived path aliases that keeps them out of
 * stylesheet resolution.
 *
 * TypeScript `paths` never apply to CSS in Next.js — `@import` specifiers in
 * stylesheets use standard bundler resolution, including package.json
 * `exports` maps. A blind prefix-replacement alias breaks that: with
 * `"@scope/ui/*": ["../../packages/ui/src/*"]` in tsconfig, an
 * `@import "@scope/ui/globals.css"` whose real target is `exports`-mapped
 * gets rewritten to a nonexistent source path and fails with ENOENT.
 *
 * Returning `null` for stylesheet importers makes the alias plugin fall
 * through, so Vite's own resolver handles the original specifier. JS/TS
 * importers keep the default alias behavior (Next.js applies `paths` there,
 * including for `import "@/styles/globals.css"` from a layout), and Vite's
 * glob/dynamic-import transforms — which require blind prefix replacement
 * because their patterns never exist on disk — keep working.
 *
 * `fallbacks` are the key's later `paths` targets. Like Next.js, when the
 * alias replacement doesn't resolve, each fallback replaces it in order and
 * the first that resolves wins.
 */
const QUERY_OR_HASH_RE = /[?#]/;

function createTsconfigAliasCustomResolver(
  replacement: string,
  fallbacks: readonly TsconfigPathFallback[] = [],
): ResolverFunction {
  // `ResolverFunction` is typed with rolldown's synchronous resolveId signature,
  // but the alias plugin awaits resolver results, so an async resolver is fine —
  // hence the cast.
  return async function (
    this: { resolve: ResolveFromImporter },
    updatedId: string,
    importer: string | undefined,
    options?: { skipSelf?: boolean },
  ) {
    if (isStylesheetImporter(importer)) return null;
    // Mirror the alias plugin's default resolution for every other importer.
    const resolveOptions = { ...options, skipSelf: true };
    const resolved = await this.resolve(updatedId, importer, resolveOptions);
    if (resolved) return resolved;
    // The alias plugin replaced the matched key with `replacement`, so the
    // rest of the id is `/` + the part the `*` matched, then any query/hash,
    // which every candidate keeps (`?raw`, `?url`).
    if (updatedId.startsWith(replacement)) {
      const rest = updatedId.slice(replacement.length);
      const postfixStart = rest.search(QUERY_OR_HASH_RE);
      const matched = postfixStart < 0 ? rest : rest.slice(0, postfixStart);
      const postfix = postfixStart < 0 ? "" : rest.slice(postfixStart);
      for (const fallback of fallbacks) {
        let candidate: string;
        if ("fixed" in fallback) candidate = fallback.fixed;
        else if (matched.startsWith("/")) {
          candidate = fallback.prefix + matched.slice(1) + fallback.suffix;
        } else continue;
        const fallbackResolved = await this.resolve(candidate + postfix, importer, resolveOptions);
        if (fallbackResolved) return fallbackResolved;
      }
    }
    return { id: updatedId };
  } as unknown as ResolverFunction;
}

// A `paths` key whose every target is a declaration file (see
// `vitePassThrough`): returning null hands the specifier, as written, to the
// rest of Vite's resolution, after the broader keys this entry shadows.
const resolveTsconfigPassThrough = (() => null) as unknown as ResolverFunction;

// Vite's alias plugin matching: a RegExp is tested, a string matches the id
// itself or a path below it.
function aliasFindMatches(find: string | RegExp, id: string): boolean {
  if (typeof find === "string") return id === find || id.startsWith(`${find}/`);
  // A g or y flag makes test() start at lastIndex and advance it. Test from the
  // start, as rolldown's alias plugin does, and leave the caller's state.
  const { lastIndex } = find;
  find.lastIndex = 0;
  const matches = find.test(id);
  find.lastIndex = lastIndex;
  return matches;
}

// Vite tests alias finds against the full importee, so an exact key ends at
// the specifier or before its query/hash (`key?raw`, `key#hash`).
function exactTsconfigKeyFind(find: string): RegExp {
  return new RegExp(`^${escapeRegExp(find)}(?=[?#]|$)`);
}

/**
 * Convert the merged alias map into Vite alias entries, attaching the
 * stylesheet-scoping resolver to entries that came from tsconfig `paths`.
 * Array order preserves the map's first-match ordering.
 *
 * Exact tsconfig keys come first as anchored RegExps: a string `find` would
 * also match paths below the key, so `"@acme/pkg": ["./src/index.ts"]` would
 * rewrite `@acme/pkg/runtime` to `./src/index.ts/runtime`. TypeScript and
 * Next.js match such keys only against the exact specifier and prefer them over
 * `*` patterns.
 */
function buildResolveAliasEntries(
  aliasMap: Record<string, string>,
  tsconfigPathAliases: Record<string, string>,
  tsconfigExactPathAliases: Record<string, string>,
  explicitAliases: Record<string, string>,
  tsconfigPathFallbacks: Record<string, TsconfigPathFallback[]> = {},
  tsconfigExactPathFallbacks: Record<string, TsconfigPathFallback[]> = {},
  tsconfigPassThrough: readonly string[] = [],
  tsconfigExactPassThrough: readonly string[] = [],
): Alias[] {
  const exactEntries: Alias[] = [
    ...Object.entries(tsconfigExactPathAliases)
      .filter(([find]) => !Object.hasOwn(explicitAliases, find))
      .map(([find, replacement]) => ({
        find: exactTsconfigKeyFind(find),
        replacement,
        customResolver: createTsconfigAliasCustomResolver(
          replacement,
          tsconfigExactPathFallbacks[find],
        ),
      })),
    ...tsconfigExactPassThrough
      .filter((find) => !Object.hasOwn(explicitAliases, find))
      .map((find) => ({
        find: exactTsconfigKeyFind(find),
        replacement: find,
        customResolver: resolveTsconfigPassThrough,
      })),
  ];
  const passThrough = new Set(tsconfigPassThrough);
  return [
    ...exactEntries,
    ...Object.entries(aliasMap).map(([find, replacement]) =>
      passThrough.has(find) && !Object.hasOwn(explicitAliases, find)
        ? {
            // A `foo/*` key keeps its `/`, so it matches `foo/...` but not bare
            // `foo`, which a string find would also match.
            find: new RegExp(`^${escapeRegExp(find)}/`),
            replacement: `${find}/`,
            customResolver: resolveTsconfigPassThrough,
          }
        : Object.hasOwn(tsconfigPathAliases, find) && !Object.hasOwn(explicitAliases, find)
          ? {
              find,
              replacement,
              customResolver: createTsconfigAliasCustomResolver(
                replacement,
                tsconfigPathFallbacks[find],
              ),
            }
          : wildcardAliasEntry(find, replacement),
    ),
  ];
}

/**
 * A next.config alias. A key with a `*` (Turbopack `resolveAlias` like
 * `"@/*": "./app/*"`) is a wildcard: Turbopack's `AliasPattern::Wildcard`
 * (turbopack-core resolve/alias_map.rs) matches a request with the key's
 * prefix and suffix, and the target's `*` gets what was between. Vite's
 * string `find` would only match the literal key.
 */
function wildcardAliasEntry(find: string, replacement: string): Alias {
  const star = find.indexOf("*");
  if (star === -1) return { find, replacement };
  const prefix = escapeRegExp(find.slice(0, star));
  const suffix = escapeRegExp(find.slice(star + 1));
  const exclusions = find.slice(0, star) === "/" ? fileSystemPathExclusion(replacement) : "";
  return {
    find: new RegExp(`^${prefix}${exclusions}(.*)${suffix}$`),
    // Literal `$` in the target, then the capture for its `*`.
    replacement: replacement.replaceAll("$", "$$$$").replace("*", () => "$1"),
  };
}

/**
 * A `/*` key (test/e2e/app-dir/scss/npm-import-tilde: `'/*': './*'`) matches
 * Turbopack's server-relative requests: Turbopack's file system starts at the
 * project, so `/x` can only mean a project file. Vite ids are OS paths, and
 * vinext's entries import its runtime and React by absolute path
 * (`/home/…/vinext/dist/…`), which the alias would remap under the project.
 * A request whose first segment is a top-level directory of the OS root that
 * the alias target lacks is such a path, so the alias leaves it alone, as it
 * does Vite's `/@fs/` and `/@id/` ids.
 */
function fileSystemPathExclusion(replacement: string): string {
  const star = replacement.indexOf("*");
  const target = star === -1 ? "" : toSlash(replacement.slice(0, star));
  if (process.platform === "win32" || !target.startsWith("/")) return "";
  let osRootEntries: string[];
  let targetEntries: Set<string>;
  try {
    osRootEntries = fs.readdirSync("/");
    targetEntries = new Set(fs.readdirSync(target));
  } catch {
    return "";
  }
  const segments = osRootEntries
    .filter((entry) => !targetEntries.has(entry))
    .map((entry) => `${escapeRegExp(entry)}/`);
  return `(?!(?:${[...segments, "@fs/", "@id/"].join("|")}))`;
}

// Vite 8 logs a deprecation warning when `resolve.alias` contains a
// `customResolver`. vinext uses one deliberately (see
// `createTsconfigAliasCustomResolver`): the aliases must stay in `resolve.alias`
// for Vite's glob/dynamic-import transforms and internal resolvers, but must
// not apply inside stylesheet resolution — and only a `customResolver` can
// observe the importer there. Filter the warning so every project with
// tsconfig `paths` doesn't boot with it.
const ALIAS_CUSTOM_RESOLVER_DEPRECATION_RE =
  /`resolve\.alias` contains an alias with `customResolver` option/;
const VINEXT_FILTERED_ALIAS_DEPRECATION_WARN = Symbol.for("vinext.filteredAliasDeprecationWarn");

function suppressAliasCustomResolverDeprecationWarning(logger: Logger): Logger {
  const marker = logger as Logger & { [VINEXT_FILTERED_ALIAS_DEPRECATION_WARN]?: true };
  if (marker[VINEXT_FILTERED_ALIAS_DEPRECATION_WARN]) return logger;

  const warn = logger.warn.bind(logger);
  logger.warn = (msg, warnOptions) => {
    if (ALIAS_CUSTOM_RESOLVER_DEPRECATION_RE.test(stripAnsi(msg))) return;
    warn(msg, warnOptions);
  };
  marker[VINEXT_FILTERED_ALIAS_DEPRECATION_WARN] = true;
  return logger;
}

// Virtual module IDs for Pages Router production build
const VIRTUAL_WORKER_ENTRY = "virtual:vinext-worker-entry";
const RESOLVED_WORKER_ENTRY = VIRTUAL_PREFIX + VIRTUAL_WORKER_ENTRY;
const VIRTUAL_REQUEST_STAGE = "virtual:vinext-request-stage";
const RESOLVED_REQUEST_STAGE = VIRTUAL_PREFIX + VIRTUAL_REQUEST_STAGE;
const VIRTUAL_RESPONSE_STAGE = "virtual:vinext-response-stage";
const RESOLVED_RESPONSE_STAGE = VIRTUAL_PREFIX + VIRTUAL_RESPONSE_STAGE;
const VIRTUAL_SERVER_ENTRY = "virtual:vinext-server-entry";
const RESOLVED_SERVER_ENTRY = VIRTUAL_PREFIX + VIRTUAL_SERVER_ENTRY;
const VIRTUAL_PAGES_REQUEST_ENTRY = "virtual:vinext-pages-request-entry";
const RESOLVED_PAGES_REQUEST_ENTRY = VIRTUAL_PREFIX + VIRTUAL_PAGES_REQUEST_ENTRY;
const VIRTUAL_PAGES_RESPONSE_ENTRY = "virtual:vinext-pages-response-entry";
const RESOLVED_PAGES_RESPONSE_ENTRY = VIRTUAL_PREFIX + VIRTUAL_PAGES_RESPONSE_ENTRY;
const VIRTUAL_CLIENT_ENTRY = "virtual:vinext-client-entry";
const RESOLVED_CLIENT_ENTRY = VIRTUAL_PREFIX + VIRTUAL_CLIENT_ENTRY;
const VIRTUAL_PAGES_CLIENT_ASSETS = "virtual:vinext-pages-client-assets";
const RESOLVED_PAGES_CLIENT_ASSETS = VIRTUAL_PREFIX + VIRTUAL_PAGES_CLIENT_ASSETS;

// Virtual module IDs for App Router entries
const VIRTUAL_RSC_ENTRY = "virtual:vinext-rsc-entry";
const RESOLVED_RSC_ENTRY = VIRTUAL_PREFIX + VIRTUAL_RSC_ENTRY;
const VIRTUAL_CACHEABILITY_MANIFEST = "virtual:vinext-cacheability-manifest";
const RESOLVED_CACHEABILITY_MANIFEST = VIRTUAL_PREFIX + VIRTUAL_CACHEABILITY_MANIFEST;
const VIRTUAL_CACHEABILITY_REQUEST_PROJECTION = "virtual:vinext-cacheability-request-projection";
const RESOLVED_CACHEABILITY_REQUEST_PROJECTION =
  VIRTUAL_PREFIX + VIRTUAL_CACHEABILITY_REQUEST_PROJECTION;
const VIRTUAL_PREGENERATED_CONCRETE_PATHS = "virtual:vinext-pregenerated-concrete-paths";
const RESOLVED_PREGENERATED_CONCRETE_PATHS = VIRTUAL_PREFIX + VIRTUAL_PREGENERATED_CONCRETE_PATHS;
// Worker builds keep these virtual ids external; renderChunk points each import
// at the module vinext emits (and deploy steps fill) at the output root.
const OUTPUT_ROOT_SERVER_EXTERNALS: ReadonlyMap<string, string> = new Map([
  [VIRTUAL_CACHEABILITY_MANIFEST, CACHEABILITY_MANIFEST_MODULE],
  [VIRTUAL_CACHEABILITY_REQUEST_PROJECTION, CACHEABILITY_REQUEST_PROJECTION_MODULE],
  [VIRTUAL_PREGENERATED_CONCRETE_PATHS, PREGENERATED_CONCRETE_PATHS_MODULE],
]);
const VIRTUAL_APP_REQUEST_ENTRY = "virtual:vinext-app-request-entry";
const RESOLVED_APP_REQUEST_ENTRY = VIRTUAL_PREFIX + VIRTUAL_APP_REQUEST_ENTRY;
const VIRTUAL_APP_RESPONSE_ENTRY = "virtual:vinext-app-response-entry";
const RESOLVED_APP_RESPONSE_ENTRY = VIRTUAL_PREFIX + VIRTUAL_APP_RESPONSE_ENTRY;
const VIRTUAL_APP_SSR_ENTRY = "virtual:vinext-app-ssr-entry";
const RESOLVED_APP_SSR_ENTRY = VIRTUAL_PREFIX + VIRTUAL_APP_SSR_ENTRY;
const VIRTUAL_APP_BROWSER_ENTRY = "virtual:vinext-app-browser-entry";
const RESOLVED_APP_BROWSER_ENTRY = VIRTUAL_PREFIX + VIRTUAL_APP_BROWSER_ENTRY;
const VIRTUAL_APP_ROUTE_MANIFEST = "virtual:vinext-app-route-manifest";
const RESOLVED_APP_ROUTE_MANIFEST = VIRTUAL_PREFIX + VIRTUAL_APP_ROUTE_MANIFEST;
const VIRTUAL_APP_CAPABILITIES = "virtual:vinext-app-capabilities";
const RESOLVED_APP_CAPABILITIES = VIRTUAL_PREFIX + VIRTUAL_APP_CAPABILITIES;
const VIRTUAL_ROOT_PARAMS = "virtual:vinext-root-params";
const RESOLVED_ROOT_PARAMS = VIRTUAL_PREFIX + VIRTUAL_ROOT_PARAMS;
const VIRTUAL_NEXT_IMAGE_RSC = "virtual:vinext-next-image-rsc";
const RESOLVED_NEXT_IMAGE_RSC = VIRTUAL_PREFIX + VIRTUAL_NEXT_IMAGE_RSC;
const APP_REQUEST_STAGE_ENTRY = resolveRuntimeEntryModule("app-request-stage-independent-entry");
const APP_RESPONSE_STAGE_ENTRY = resolveRuntimeEntryModule("app-response-stage-entry");
const PAGES_REQUEST_STAGE_ENTRY = resolveRuntimeEntryModule("pages-request-stage-entry");
const PAGES_RESPONSE_STAGE_ENTRY = resolveRuntimeEntryModule("pages-response-stage-entry");
const NITRO_PUBLIC_FILES_ENTRY = resolveRuntimeEntryModule("nitro-public-files");
const NITRO_PUBLIC_FILES_PLUGIN = resolveRuntimeEntryModule("nitro-public-files-plugin");
const NITRO_PRERENDER_SEED_ENTRY = resolveRuntimeEntryModule("nitro-prerender-seed");
const SEED_CACHE_ENTRY = resolveRuntimeEntryModule("seed-cache");
const SRVX_MIDDLEWARE_ORIGIN_ENTRY = resolveRuntimeEntryModule("srvx-middleware-origin");
const WORKER_ROUTER_ENTRIES = new Set([
  resolveRuntimeEntryModule("app-router-entry"),
  resolveRuntimeEntryModule("pages-router-entry"),
]);
/** Virtual module that registers config-driven cache adapters (see VinextOptions.cache). */
const RESOLVED_CACHE_ADAPTERS = VIRTUAL_PREFIX + VIRTUAL_CACHE_ADAPTERS;
/** CDN-only registrar kept out of the data-cache response graph. */
const RESOLVED_CDN_CACHE_ADAPTER = VIRTUAL_PREFIX + VIRTUAL_CDN_CACHE_ADAPTER;
/** Virtual module that registers the config-driven image optimizer (see VinextOptions.images). */
const RESOLVED_IMAGE_ADAPTERS = VIRTUAL_PREFIX + VIRTUAL_IMAGE_ADAPTERS;
/** Virtual module for composed instrumentation-client bootstrap. */
const VIRTUAL_INSTRUMENTATION_CLIENT = "private-next-instrumentation-client";
const VIRTUAL_INJECTED_INSTRUMENTATION = "virtual:vinext-injected-instrumentation";
const RESOLVED_INJECTED_INSTRUMENTATION = `${VIRTUAL_PREFIX}${VIRTUAL_INJECTED_INSTRUMENTATION}.mjs`;
const RESOLVED_INSTRUMENTATION_CLIENT = `${VIRTUAL_PREFIX}${VIRTUAL_INSTRUMENTATION_CLIENT}.mjs`;
/** What a static image import resolves to, beside its URL (Next.js' StaticImageData). */
type StaticImageMeta = { width: number; height: number } & StaticImageBlur;

/** Image file extensions handled by the vinext:image-imports plugin.
 *  Shared between the Rolldown hook filter and the transform handler regex. */
const IMAGE_EXTS = "png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?";
/** Matches a trailing image extension on an import path. Built once: `IMAGE_EXTS`
 *  is constant, so there is no need to recompile this per transform invocation. */
const IMAGE_EXT_RE = new RegExp(`\\.(${IMAGE_EXTS})$`);

function createStaticImageAsset(imagePath: string): { fileName: string; source: Buffer } {
  const source = fs.readFileSync(imagePath);
  const extension = path.extname(imagePath);
  const name = path.basename(imagePath, extension);
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 8);
  return { fileName: `media/${name}.${hash}${extension}`, source };
}

/**
 * Absolute path to vinext's shims directory, with a trailing slash. Forward
 * slashes are guaranteed by pathslash's `path.resolve`, matching the Vite
 * module ids (always forward-slash) that the `id.startsWith(_shimsDir)`
 * prefix checks in the font plugins and clientManualChunks compare against.
 * The trailing "/" keeps those prefix checks directory-exact.
 */
const _shimsDir = path.resolve(__dirname, "shims") + "/";
const _serverDir = path.resolve(__dirname, "server");
const _fontGoogleShimPath = resolveShimModulePath(_shimsDir, "font-google");
const _fontUtilsShimPath = resolveShimModulePath(_shimsDir, "font-utils");
const _appBrowserServerActionClientPath = resolveShimModulePath(
  _serverDir,
  "app-browser-server-action-client",
);
const _appRscCombinedHandlerPath = resolveShimModulePath(_serverDir, "app-rsc-combined-handler");
const _appRscHandlerPath = resolveShimModulePath(_serverDir, "app-rsc-handler");
const _pagesClientAssetsPath = resolveShimModulePath(_serverDir, "pages-client-assets");
const _imageLoaderFilePath = resolveShimModulePath(_shimsDir, "image-loader-file");
// Source checkouts resolve to TypeScript and must stay in Vite's graph so tests
// do not execute a stale dist build. Published packages resolve to emitted JS,
// which Node can load natively outside the RSC transform graph.
const _canExternalizeAppRscHandler =
  _appRscHandlerPath.endsWith(".js") && _appRscCombinedHandlerPath.endsWith(".js");

/**
 * Resolve the module behind `vinext/shims/image-loader-file`. Ported from
 * Next.js's `images.loaderFile` normalization in server/config.ts: the file
 * is used when `images.loader` is unset, "default" or "custom", and must exist.
 */
function resolveImageLoaderFile(images: NextConfig["images"], root: string): string {
  const loaderFile = images?.loaderFile;
  if (!loaderFile) return _imageLoaderFilePath;
  const loader = images.loader ?? "default";
  if (loader !== "default" && loader !== "custom") {
    throw new Error(
      `Specified images.loader property (${loader}) cannot be used with images.loaderFile property. Please set images.loader to "custom".`,
    );
  }
  // path.join (not resolve), as in Next.js: "/loader.js" is project-relative.
  const absolutePath = path.join(root, loaderFile);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`Specified images.loaderFile does not exist at "${absolutePath}".`);
  }
  return absolutePath;
}

function isValidExportIdentifier(name: string): boolean {
  return /^[$A-Z_a-z][$\w]*$/.test(name);
}

function isVirtualEntryFacade(id: string | null | undefined, virtualId: string): boolean {
  if (!id) return false;
  // The id is Rolldown bundle metadata (chunk.facadeModuleId) — external
  // origin, so a Windows facade produced by joining a virtual specifier onto
  // an importer directory can carry native backslashes. Normalize up front so
  // only the forward-slash suffix check is needed (same pattern as the
  // resolveId handlers).
  const cleanId = toSlash(id.startsWith(VIRTUAL_PREFIX) ? id.slice(1) : id);
  return cleanId === virtualId || cleanId.endsWith("/" + virtualId);
}

/**
 * Returns the leading React `"use client"` or `"use server"` directive after
 * stripping leading comments, hashbang, and whitespace.
 *
 * Used by `vinext:jsx-in-js` to opt `.js` files inside `node_modules` into the
 * JSX transform. We mirror `@vitejs/plugin-rsc`'s detection by looking at the
 * directive prologue rather than scanning the whole file — `code.includes`
 * alone would match incidental occurrences in template literals or comments.
 */
function getLeadingReactDirective(code: string): "use client" | "use server" | null {
  let i = 0;
  const len = code.length;
  // Strip BOM.
  if (code.charCodeAt(0) === 0xfeff) i = 1;
  // Strip hashbang.
  if (code[i] === "#" && code[i + 1] === "!") {
    const nl = code.indexOf("\n", i);
    if (nl === -1) return null;
    i = nl + 1;
  }
  while (i < len) {
    // Skip whitespace.
    while (i < len && /\s/.test(code[i] ?? "")) i++;
    if (i >= len) return null;
    // Skip line comments.
    if (code[i] === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i + 2);
      if (nl === -1) return null;
      i = nl + 1;
      continue;
    }
    // Skip block comments.
    if (code[i] === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }
    // At first non-comment, non-whitespace token. Must be a string literal
    // directive to qualify (per ECMA-262 Directive Prologue grammar).
    const quote = code[i];
    if (quote !== '"' && quote !== "'") return null;
    const closing = code.indexOf(quote, i + 1);
    if (closing === -1) return null;
    const directive = code.slice(i + 1, closing);
    if (directive === "use client" || directive === "use server") return directive;
    // Other directives (e.g., "use strict") may precede the React directive.
    // Continue scanning past the statement-terminating `;` or newline.
    i = closing + 1;
    while (i < len && (code[i] === ";" || code[i] === " " || code[i] === "\t")) i++;
    if (code[i] === "\n") i++;
  }
  return null;
}

function hasReactDirective(code: string): boolean {
  return getLeadingReactDirective(code) !== null;
}

/**
 * Resolve a project directory through symlinks the way Vite resolves
 * `config.root` (and Next.js its project dir), so route files, `server.config.root`
 * and module ids all share one path.
 */
function resolveProjectDir(dir: string, preserveSymlinks: boolean | undefined): string {
  if (preserveSymlinks) return toSlash(dir);
  try {
    const realDir = fs.realpathSync.native(dir);
    // Like Vite, keep a mapped network drive's letter instead of its UNC path.
    if (process.platform === "win32" && realDir.startsWith("\\\\") && !/^[\\/]{2}/.test(dir)) {
      return toSlash(fs.realpathSync(dir));
    }
    return toSlash(realDir);
  } catch {
    return toSlash(dir);
  }
}

function generateRootParamsModule(rootParamNames: Iterable<string>): string {
  const names = Array.from(new Set(rootParamNames)).filter(isValidExportIdentifier).sort();
  if (names.length === 0) return "export {};\n";

  const rootParamsShimPath = resolveShimModulePath(_shimsDir, "root-params");
  const exports = names
    .map((name) => `export function ${name}() { return getRootParam(${JSON.stringify(name)}); }`)
    .join("\n");
  return `import { getRootParam } from ${JSON.stringify(rootParamsShimPath)};\n${exports}\n`;
}

/**
 * Public `next/*` entries with a react-server facade for the RSC environment.
 * Maps import specifier → shim name. In the RSC env, resolveId resolves
 * `shims/next/<shim>.react-server`; in other envs, `shims/next/<shim>`.
 *
 * These MUST NOT appear in `nextShimMap` (resolve.alias) because Vite's
 * alias plugin runs before user `enforce:"pre"` plugins — aliases are
 * unoverridable. Keeping them out of the alias lets the resolveId hook
 * control resolution per-environment.
 *
 * To add a new react-server facade:
 *   1. Create `next/<shim>.react-server.ts` in src/shims/
 *   2. Mark the entry `reactServer: true` in public-shim-map.json.
 */
type PublicNextShimDefinition = {
  shim: string;
  types: "upstream" | "vinext";
  reactServer?: boolean;
};

const _publicNextShimMap = publicNextShimMapJson as Record<string, PublicNextShimDefinition>;

/**
 * Shims whose `next/*` entry resolves to a public facade, `shims/next/<shim>`,
 * re-exporting only the names Next.js 16.4.6's entry exports at runtime (see
 * shims/next/navigation.ts). The shim itself stays vinext's runtime module,
 * imported by its internal path (`vinext/shims/<shim>`). The other entries
 * have no runtime module in Next.js 16.4.6: next/font/* is compiled away,
 * next/amp and next/config were removed, and
 * next/experimental/image-optimizer-transform is vinext's own.
 */
const _publicNextFacadeShims = new Set([
  "app",
  "cache",
  "compat-router",
  "constants",
  "document",
  "dynamic",
  "error",
  "form",
  "head",
  "headers",
  "image",
  "legacy-image",
  "link",
  "navigation",
  "offline",
  "og",
  "router",
  "script",
  "server",
  "web-vitals",
]);

/** The module a public `next/*` entry resolves to, relative to the shims dir. */
function publicNextShimModule(shim: string): string {
  // next/client, the Pages Router's browser bootstrap: its shim is
  // shims/next-client.ts (shims/client-*.ts are vinext's own modules). Real
  // Next.js's module reads `process.env.*` at evaluation, which throws in
  // the browser.
  if (shim === "next-client") return "next/client";
  return _publicNextFacadeShims.has(shim) ? `next/${shim}` : shim;
}

const _reactServerShims = new Map<string, string>();
for (const [specifier, definition] of Object.entries(_publicNextShimMap)) {
  if (!definition.reactServer) continue;
  _reactServerShims.set(specifier, definition.shim);
  _reactServerShims.set(`${specifier}.js`, definition.shim);
}
_reactServerShims.set("next/dist/client/components/navigation", "navigation");

// Next.js warns once per process when a Server Component imports next/head.
let _warnedNextHeadInServerComponent = false;
const NEXT_HEAD_IN_SERVER_COMPONENT_WARNING =
  "Warning: You're using `next/head` inside the `app` directory, please migrate to the Metadata API. See https://nextjs.org/docs/app/building-your-application/upgrading/app-router-migration#step-3-migrating-nexthead for more details.";
const NEXT_HEAD_IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']next\/head(?:\.js)?["']/;
const USE_CLIENT_DIRECTIVE_RE = /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*["']use client["']/;

const clientManualChunks = createClientManualChunks(_shimsDir);
const clientCodeSplittingConfig = createClientCodeSplittingConfig(clientManualChunks);
const appClientManualChunks = createClientManualChunks(_shimsDir, true);
const appClientCodeSplittingConfig = createClientCodeSplittingConfig(appClientManualChunks);
const appOnlyClientManualChunks = createClientManualChunks(_shimsDir, true, false);
const appOnlyClientCodeSplittingConfig = createClientCodeSplittingConfig(appOnlyClientManualChunks);

/** Whether a build config sets how its output is split into chunks. */
function buildSetsChunking(build: UserConfig["build"] | undefined): boolean {
  const outputs = [build?.rolldownOptions?.output, build?.rollupOptions?.output].flatMap((output) =>
    output === undefined ? [] : Array.isArray(output) ? output : [output],
  );
  return outputs.some((output) => {
    const { advancedChunks, codeSplitting, inlineDynamicImports, manualChunks } = output as {
      advancedChunks?: unknown;
      codeSplitting?: unknown;
      inlineDynamicImports?: unknown;
      manualChunks?: unknown;
    };
    return (
      advancedChunks !== undefined ||
      codeSplitting !== undefined ||
      inlineDynamicImports !== undefined ||
      manualChunks !== undefined
    );
  });
}

function getClientOutputConfig(preserveAppRouteBoundaries = false, hasPagesRouter = true) {
  const codeSplitting = !preserveAppRouteBoundaries
    ? clientCodeSplittingConfig
    : hasPagesRouter
      ? appClientCodeSplittingConfig
      : appOnlyClientCodeSplittingConfig;
  // File names are defaults that yield to user config; see
  // createClientOutputFileNameDefaults and vinext:css-url-assets-defaults.
  return { codeSplitting };
}

export type VinextOptions = {
  /**
   * Base directory containing the app/ and pages/ directories.
   * Can be an absolute path or a path relative to the Vite root.
   *
   * By default, vinext auto-detects: checks for app/ and pages/ at the
   * project root first, then falls back to src/app/ and src/pages/.
   */
  appDir?: string;
  /**
   * Force-disable App Router detection even when an app/ directory exists.
   * Only the Pages Router pipeline will be active.
   * Intended for testing and tools that need to build only the Pages Router
   * bundle from a hybrid (app + pages) project.
   * @default false
   */
  disableAppRouter?: boolean;
  /**
   * Turn off Next.js-like client chunking in App Router production builds.
   * By default, client components that the same routes use load through one
   * shared chunk, as they do from Next.js' per-route client entries. Set this
   * to load each client component from its own chunk instead, for example to
   * control chunking entirely through your own chunk groups. vinext already
   * turns this chunking off when the client build has chunk groups other than
   * its own (`codeSplitting.groups`, `advancedChunks` or `manualChunks`).
   * @default false
   */
  disableNextLikeChunking?: boolean;
  /**
   * Override the output directory for the RSC server bundle.
   * Absolute paths are used as-is; relative paths are resolved from the
   * Vite root. Defaults to "<build.outDir>/server", "dist/server" unless
   * Vite's `build.outDir` is set.
   * Intended for tests that need to build multiple fixtures in parallel
   * without clobbering each other's output.
   */
  rscOutDir?: string;
  /**
   * Override the output directory for the SSR bundle.
   * Defaults to "<build.outDir>/server/ssr" ("dist/server/ssr").
   */
  ssrOutDir?: string;
  /**
   * Override the output directory for the client bundle.
   * Defaults to "<build.outDir>/client" ("dist/client"). Like rscOutDir and
   * ssrOutDir, it is not supported by `vinext start` or `output: "standalone"`,
   * which expect the default dist/ layout.
   */
  clientOutDir?: string;
  /**
   * Inline Next.js config for projects that want to configure vinext from
   * vite.config without a separate next.config file.
   *
   * When provided, vinext skips loading next.config.* from disk and uses this
   * value instead. Supports both object-form and function-form config.
   */
  nextConfig?: NextConfigInput;
  /**
   * Auto-register @vitejs/plugin-rsc when an app/ directory is detected.
   * Set to `false` to disable auto-registration (e.g. if you configure
   * @vitejs/plugin-rsc manually with custom options).
   * @default true
   */
  rsc?: boolean;
  /**
   * Options passed to @vitejs/plugin-react (React Fast Refresh + JSX transform).
   * Enabled by default. Set to `false` to disable (e.g. if you configure
   * @vitejs/plugin-react manually in your vite.config.ts), or pass an options
   * object to customize the Babel transform.
   *
   * Pass `{ compiler: true }` to enable the React Compiler. That requires
   * @vitejs/plugin-react 6.1+ and the optional `oxc-transform-react` package.
   * @default true
   */
  react?: VitePluginReactOptions | boolean;
  /**
   * Enable build-time precompression of static assets (.br, .gz, .zst).
   *
   * When enabled, hashed assets in the client build are precompressed at
   * build time so the production server can serve them without on-the-fly
   * compression overhead.
   *
   * Disabled by default. Not useful when deploying to edge platforms
   * (Cloudflare Workers, Nitro) that handle compression at the CDN layer.
   *
   * Can also be enabled by setting the `VINEXT_PRECOMPRESS=1` environment
   * variable (useful for CI pipelines that cannot modify vite.config.ts).
   * @default false
   */
  precompress?: boolean;
  /**
   * Pre-render routes after `vite build`.
   *
   * Use `true` as shorthand for `{ routes: "*" }`. The object form is
   * available so future releases can support narrower route selections, but
   * currently only `"*"` is supported.
   *
   * The `vinext-cloudflare deploy --prerender-all` flag takes priority when
   * present.
   *
   * @example
   * vinext({ prerender: true })
   *
   * @example
   * vinext({ prerender: { routes: "*" } })
   *
   * @default undefined
   */
  prerender?: VinextPrerenderConfig;
  /**
   * Configure cache handlers declaratively, so you don't need a custom worker
   * entry that calls `setDataCacheHandler()` / `setCdnCacheAdapter()`. Each slot
   * is a `{ adapter, options }` descriptor pointing at an adapter module whose
   * default export is a factory function or a class; either receives one
   * `{ env, options }` argument (classes are invoked with `new`, other
   * functions are called; see `CacheAdapterDescriptor.adapter` for how
   * classes are recognised). The plugin registers them automatically on the
   * first request, passing the host `env` (Worker bindings) so adapters that
   * need a binding — e.g. a KV namespace — can read it.
   *
   * @example
   * import { kvDataAdapter } from "@vinext/cloudflare/cache/kv-data-adapter";
   *
   * vinext({
   *   cache: {
   *     data: kvDataAdapter({ binding: "MY_KV" }),
   *   },
   * })
   */
  cache?: VinextCacheConfig;
  /**
   * Configure the server-side image optimizer declaratively. The adapter factory
   * receives the host `env`, allowing bindings such as Cloudflare Images to be
   * used by both built-in and custom worker entrypoints that forward `env`.
   *
   * @example
   * import { imagesOptimizer } from "@vinext/cloudflare/images/images-optimizer";
   *
   * vinext({ images: { optimizer: imagesOptimizer() } })
   */
  images?: VinextImageConfig;
  /**
   * Experimental vinext-only feature flags.
   */
  experimental?: {
    /**
     * Dedup client references emitted from RSC proxy modules in dev.
     * Disabled by default until the behavior is better proven across
     * ecosystem apps.
     * @default false
     */
    clientReferenceDedup?: boolean;
  };
};

type InternalVinextOptions = VinextOptions & {
  __skipBuildLifecycle?: boolean;
  __pagesClientAssetsModule?: string | null;
  /** Build output root of the parent build, for the auxiliary Pages build. */
  __buildOutDir?: string;
};

type InternalUserConfig = UserConfig & {
  [VINEXT_BUILD_LIFECYCLE_CONFIG]?: BuildLifecycleInvocation;
  [VINEXT_DEV_CLI_LIFECYCLE]?: true;
  [VINEXT_DEV_RESTART_CONFIG]?: true;
};

type NitroSetupContext = {
  options: NitroPublicFilesOptions & {
    buildDir?: string;
    exportConditions?: string[];
    ignore?: string[];
    node?: boolean;
    output?: { serverDir?: string };
    publicAssets?: { dir: string; baseURL?: string; fallthrough?: boolean; maxAge?: number }[];
    routeRules?: Record<string, { headers?: Record<string, string> }>;
    noExternals?: boolean | (string | RegExp)[];
    traceDeps?: NitroTraceDep[];
    traceOpts?: {
      hooks?: {
        tracedFiles?: (tracedFiles: TracedFiles) => void | Promise<void>;
        tracedPackages?: (tracedPackages: TracedPackages) => void | Promise<void>;
      };
    };
  };
  logger?: {
    warn?: (message: string) => void;
  };
  hooks: {
    callHook(name: string, ...args: unknown[]): Promise<unknown>;
    afterEach(callback: (event: { name: string }) => void): () => void;
  };
};

/**
 * The packages vinext names in Nitro's `traceDeps`, which Nitro copies into
 * `.output/server/node_modules` whether the server loads them or not
 * (nitrojs/nitro#4391). Server externals are not named: `mergeNitroTraceDeps`
 * adds them as patterns, so only the ones the server loads are copied (#3950).
 *
 * React is named: the SSR environment leaves `react` and `react-dom`
 * external. styled-jsx, the CommonJS dependency vinext bundles into it,
 * reaches React through an ES module in the bundle (plugins/styled-jsx.ts),
 * so its `require("react")` is an `import` like the bundle's own. Another
 * bundled CommonJS dependency's `require()` of React still becomes
 * `createRequire(import.meta.url)("react")`, which Nitro cannot see. If Nitro
 * bundled the ESM imports of React, such a require loaded a second copy from
 * the nearest node_modules (Invalid hook call), or none once `.output` moved
 * (#3746). Kept external and traced, every load resolves to the copy in
 * `.output/server/node_modules`, which Node loads once. The server always
 * loads React, so naming it copies nothing extra.
 * `transpilePackages` opts React back into the bundle, as for `vinext start`.
 */
function nitroNamedTraceDeps(
  traceDeps: readonly NitroTraceDep[],
  transpilePackages: readonly string[],
): NitroTraceDep[] {
  const reactPackages = ["react", "react-dom"].filter((name) => !transpilePackages.includes(name));
  return [...new Set([...traceDeps, ...reactPackages])];
}

function createServerEnvironmentFileNameResolver(
  config: ResolvedConfig,
  outputRoot: string,
): EmittedModuleFileNameResolver {
  const resolvedOutputRoot = path.resolve(config.root, outputRoot);
  const outputPrefixes = new Map(
    ["rsc", "ssr"].map((name) => {
      const outDir = config.environments[name]?.build.outDir;
      if (!outDir) return [name, ""] as const;
      const resolvedOutDir = path.resolve(config.root, outDir);
      if (!isPathInsideOrEqual(resolvedOutputRoot, resolvedOutDir)) return [name, ""] as const;
      const relative = path.relative(resolvedOutputRoot, resolvedOutDir);
      return [name, relative === "." ? "" : relative] as const;
    }),
  );
  return (environmentName, fileName) => {
    const prefix = environmentName ? outputPrefixes.get(environmentName) : undefined;
    return prefix ? path.join(prefix, fileName) : fileName;
  };
}

function readPackageJsonType(root: string): unknown {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8")) as {
      type?: unknown;
    };
    return pkg.type;
  } catch {
    return undefined;
  }
}

/**
 * `instrumentationInject` lets adapters and config wrappers add server
 * instrumentation without touching the app (vercel/next.js#100658). The
 * composite module imports each injected module, then the project's
 * instrumentation file; `register()` hooks run in that order, and each
 * `onRequestError()` runs on its own so one failing hook can't silence the
 * others. Null when nothing is injected.
 */
export function createInjectedInstrumentationModule(
  injected: readonly string[],
  projectInstrumentationPath: string | null,
): string | null {
  if (injected.length === 0) return null;
  const sources = projectInstrumentationPath ? [...injected, projectInstrumentationPath] : injected;
  const imports = sources
    .map(
      (source, index) =>
        `import * as __vinextInstrumentation${index} from ${JSON.stringify(source)};`,
    )
    .join("\n");
  const modules = sources.map((_, index) => `__vinextInstrumentation${index}`).join(", ");
  return `${imports}
const modules = [${modules}];
export async function register() {
  for (const mod of modules) {
    if (typeof mod.register === "function") await mod.register();
  }
}
export async function onRequestError(...args) {
  await Promise.all(
    modules.map(async (mod) => {
      if (typeof mod.onRequestError !== "function") return;
      try {
        await mod.onRequestError(...args);
      } catch (error) {
        console.error("[vinext] onRequestError handler threw:", error);
      }
    }),
  );
}
`;
}

let warnedStrictRouteMatchingDefault = false;
function warnStrictRouteMatchingDefaultOnce(): void {
  if (warnedStrictRouteMatchingDefault) return;
  warnedStrictRouteMatchingDefault = true;
  console.warn(STRICT_ROUTE_MATCHING_DEFAULT_WARNING);
}

export default function vinext(options: VinextOptions = {}): PluginOption[] {
  const internalOptions = options as InternalVinextOptions;
  const {
    supportsNativeTypeofWindowFolding: useNativeTypeofWindowFolding,
    supportsTopLevelTsconfig: canPassTsconfigToVite,
  } = assertSupportedViteVersion();
  // Reserve CLI ownership while evaluating the outer config, before an earlier
  // plugin's config hook can create a nested programmatic Vite server.
  const reservedDevCliInvocation = reserveViteCliDevInvocation();
  const prerenderConfig = normalizeVinextPrerenderConfig(options.prerender);
  const cacheAdapterBuildOutputs = [options.cache?.data?.output, options.cache?.cdn?.output].filter(
    (output) => output !== undefined,
  );
  let root: string;
  // The dynamic metadata image route files of the last metadata scan, by
  // their path and real path, for the metadata image default export check.
  let metadataImageRouteFiles: {
    routes: readonly MetadataFileRoute[];
    files: ReadonlySet<string>;
  } | null = null;
  const projectReactViewTransitionExports = new Map<
    "default" | "react-server",
    ReadonlySet<ViewTransitionApiName>
  >();
  let pagesDir: string;
  let canonicalPagesDir: string;
  let appDir: string;
  let canonicalAppDir: string;
  let hasAppDir = false;
  let hasPagesDir = false;
  let nextConfig: ResolvedNextConfig;
  let nitroBuildDir: string | undefined;
  let nitroOptions: NitroSetupContext["options"] | undefined;
  // The options of the Nitro build that bundles the server, not the
  // prerenderer's instance (vinext:nitro-required-externals).
  let nitroTraceOptions: NitroSetupContext["options"] | undefined;
  // Nitro's own condition for tracing externals instead of bundling them.
  const nitroTracesExternals = () =>
    !!nitroTraceOptions?.node && nitroTraceOptions.noExternals !== true;
  // The project dependencies a Pages Router build may leave external, which
  // Nitro must trace before the server environments are built, and the ones
  // of them Nitro does trace (a `!name` traceDeps entry or `noExternals`
  // match keeps a package bundled). Set in the config hook.
  let pagesNitroExternalCandidates: string[] = [];
  let pagesNitroTracedPackages: ReadonlySet<string> | undefined;
  // The dev server's server.fs.deny list, which vinext:dev-deny-build-output
  // sets in its config hook and extends in its configEnvironment hook.
  let devFsDeny: string[] | undefined;
  let devFsDenyProtectedDirs: ProtectedSourceDirs = {};
  function addDevFsDeny(outputDirs: string[]): void {
    if (!devFsDeny) return;
    const globs = getBuildOutputFsDeny({ root, outputDirs, protectedDirs: devFsDenyProtectedDirs });
    for (const glob of globs) if (!devFsDeny.includes(glob)) devFsDeny.push(glob);
  }
  let fileMatcher: ReturnType<typeof createValidFileMatcher>;
  // Set while the TypeScript version warning may still apply: Next's dev
  // server checks again when the first TypeScript file or tsconfig appears.
  let typeScriptVersionCheck: TypeScriptVersionCheck | null = null;
  let middlewarePath: string | null = null;
  let canonicalMiddlewarePath: string | null = null;
  let instrumentationPath: string | null = null;
  // The project's own instrumentation file. With `instrumentationInject`,
  // `instrumentationPath` is the composite module that runs the injected
  // modules before it.
  let projectInstrumentationPath: string | null = null;
  let injectedInstrumentationModule: string | null = null;
  let instrumentationClientPath: string | null = null;
  let clientInjectModule: string | null = null;
  let globalNotFoundCssIsolationPath: string | null = null;
  // Resolved in the `config` hook from the user's `build.assetsInlineLimit`
  // (default 0 = always emit files, matching Next's `asset/resource`). Read by
  // the per-environment build config and the `configEnvironment` defaults
  // plugin. `config` runs before `configEnvironment`/build, and the `= 0`
  // initializer guards any unexpected hook ordering.
  let clientAssetsInlineLimit: NonNullable<UserConfig["build"]>["assetsInlineLimit"] = 0;
  // Final top-level `server.preTransformRequests`, captured by the post
  // `config` hook of `vinext:server-pretransform-defaults`.
  let serverPreTransformRequests: boolean | undefined;
  // Set in the `config` hook when vinext owns the client build's output shape.
  // The `configEnvironment` defaults plugin then fills in client file names the
  // user left unset, so a user's entry/chunk/asset file names win.
  let clientOutputFileNamesAssetsDir: string | null = null;
  // Plain Pages builds (no App Router, Cloudflare or Nitro) used to seed their
  // SSR environment from vinext's top-level client output. Keep that SSR
  // naming as defaults: SSR-emitted asset URLs must match the client's.
  let plainPagesSsrFileNamesAssetsDir: string | null = null;
  // User file names from top-level `build` and each `environments.<name>`,
  // captured before Vite seeds every environment from top-level `build`.
  // Top-level names are client naming: server environments that only inherited
  // them are reset, and a client-environment asset name is copied onto them so
  // server-emitted asset URLs match the files the client build writes.
  let topLevelFileNames: ReturnType<typeof getOutputFileNames> = {};
  let environmentFileNames: Record<string, ReturnType<typeof getOutputFileNames>> = {};
  let hasCloudflarePlugin = false;
  let matchedMultiStageOutput: VinextMultiStageOutput | undefined;
  let selectedMultiStageOutput: VinextMultiStageOutput | undefined;
  const isMultiStageServerEnvironment = (environment: {
    config: { build: { ssr?: unknown }; consumer?: string };
    name: string;
  }): boolean =>
    // A `client` environment can inherit a top-level `build.ssr` inside
    // createBuilder().buildApp(), but it still bundles for the browser beside
    // the real `ssr` environment. Legacy `vite build --ssr` names its sole
    // environment `ssr`, so only server consumers ever own stage entries.
    // In App Router builds only `rsc` owns the app's request/response stages;
    // auxiliary Workers are also server environments but must keep their own entries.
    isServerEnvironment(environment) && (!hasAppDir || environment.name === "rsc");
  let warnedInlineNextConfigOverride = false;
  let hasNitroPlugin = false;
  // The server environments whose chunking the app's own config chose (read
  // from the config vinext's config hook receives, before other plugins add
  // theirs). Under Nitro the others are built as one chunk each.
  let appChosenServerChunking = new Set<string>();
  let nitroHostRuntime: "node" | "worker" = "node";
  // Copies `outputFileTracingIncludes` files Nitro's dependency trace did not
  // write into its server output; set by the Nitro setup hook.
  let writeNitroTraceIncludes: (() => void) | undefined;
  // Whether vinext's Nitro runtime plugin runs requests for public files
  // through vinext and serves the files through Nitro's static handler.
  let nitroPublicFiles = false;
  let nitroPublicDir = "public";
  // Where the prerender phase that ran before Nitro bundled its server wrote
  // vinext-prerender.json and prerendered-routes/ (#3431).
  let nitroPrerenderManifestDir: string | undefined;
  let resolvedServerExternalPackages: string[] = [];
  let registerNodeOpenTelemetryLoader = false;
  let pagesTsconfigAliases: Record<string, string> = {};
  let pagesTsconfigExactAliases: Record<string, string> = {};
  // The config Next.js reads compiler options from (build/load-jsconfig.ts).
  let nextTsconfig: NextTsconfig | null = null;
  let loadNextTsconfigForRoot: (() => NextTsconfig) | null = null;
  let tsconfigPathAliasesChanged: (() => boolean) | null = null;
  let syncManagedViteTsconfig: ((next: NextTsconfig | null) => boolean) | null = null;
  let pagesBundledPackages = new Set<string>();
  let isServeCommand = false;
  // Dev-only snapshot of the runtime-qualified imports generated into the RSC
  // entry (cloudflare/vinext#2935). Ordinary route edits stay on Vite's normal
  // HMR path; only an effective runtime change needs the entry regenerated.
  let devAppRouteRuntimeFingerprint: string | null = null;
  // Canonical ids of "use server" modules an Edge route's client boundaries
  // import, so each gets an Edge-qualified plugin-rsc reference.
  const edgeServerReferenceImportIds = new Set<string>();
  let buildEmptyOutDir: boolean | undefined;
  // Root of the build layout: Vite's `build.outDir`, "dist" by default. The
  // default RSC, SSR and client output directories and the server metadata
  // (BUILD_ID, vinext-server.json, prerender output) live below it.
  let buildOutDir = internalOptions.__buildOutDir ?? "dist";
  let hasUserBuildOutDir = internalOptions.__buildOutDir !== undefined;
  let buildLifecycleEnabled = false;
  let hasPlainPagesBuildEnvironments = false;
  let originalPlainPagesEnvironments: UserConfig["environments"] | undefined;
  let buildLifecycleInvocation: BuildLifecycleInvocation | undefined;
  let reactVersionChecked = false;
  let pagesOptimizeEntries: string[] = [];
  const importMetaUrlCapability = createImportMetaUrlPlugin({
    getRoot: () => root,
    // Next.js sets `turbopack.root` to the configured `outputFileTracingRoot`
    // or `turbopack.root`, else the workspace root it infers.
    getWorkspaceRoot: (projectRoot) =>
      nextConfig?.outputFileTracingRoot ?? findWorkspaceRoot(projectRoot),
    createEmittedModuleFileNameResolver(config) {
      if (!hasCloudflarePlugin || !hasAppDir) return undefined;
      // The Cloudflare Worker module registry mounts every emitted server
      // environment below the RSC output directory. Node and Nitro expose a
      // readable native import.meta.filename and retain environment-relative
      // chunk names as the compatibility fallback.
      const outputRoot =
        config.environments.rsc?.build.outDir ??
        options.rscOutDir ??
        path.join(buildOutDir, "server");
      return createServerEnvironmentFileNameResolver(config, outputRoot);
    },
  });
  const pagesClientAssetsOutputDirs = new Set<string>();
  // Every external import that a build points at a module emitted at the
  // output root, rewritten in one renderChunk pass (createOutputRootExternalsPlugin).
  const outputRootExternals = new OutputRootExternals();
  outputRootExternals.add(OUTPUT_ROOT_SERVER_EXTERNALS);
  // Dev dependency lists behind the Pages client assets module. Each
  // environment resolves imports with its own conditions.
  const devPagesModuleDependencyStores = new Map<
    string,
    ModuleDependencyStore<DevPagesModuleDependency>
  >();
  // Workers must keep this module inside their deployable output directory.
  // An App Router ssr output nested inside the rsc output (the default
  // dist/server/ssr, and Cloudflare's child ssr environment) ships with it,
  // so both import the rsc copy instead of carrying a second one. Node
  // resolves the import from the ssr bundle's real path, so the nesting must
  // hold through symlinks too.
  const resolvePagesClientAssetsOutputDir = (
    environmentName: string,
    outputDir: string,
    rscOutputDir: string | undefined,
  ): string => {
    if (environmentName !== "ssr") return outputDir;
    if (hasAppDir) {
      return rscOutputDir &&
        isPathInside(rscOutputDir, outputDir) &&
        realDirectoryPath(outputDir) ===
          path.join(realDirectoryPath(rscOutputDir), path.relative(rscOutputDir, outputDir))
        ? rscOutputDir
        : outputDir;
    }
    return selectedMultiStageOutput || hasCloudflarePlugin ? outputDir : path.dirname(outputDir);
  };
  const resolveRscOutputDir = (config: ResolvedConfig): string | undefined => {
    const outDir = config.environments.rsc?.build.outDir;
    return outDir ? path.resolve(config.root, outDir) : undefined;
  };
  let pagesClientAssetsModule: string | null = internalOptions.__pagesClientAssetsModule ?? null;
  let clientBuildFiles: string[] = [];
  // Dev-only public route inventory. Vite's watcher keeps this synchronized,
  // so request handling can use O(1) membership checks without filesystem I/O.
  // Production builds leave it null and scan the configured public directory
  // once while generating the RSC entry.
  let devPublicFileRoutes: Set<string> | null = null;
  let publicDirConflictOptions: Parameters<typeof assertNoPublicDirAssetConflict>[0] | null = null;
  let copyPublicDirIntoStaticExportBasePath = false;
  let rscBuildIdentity: string | undefined;
  let rscCompatibilityId: string | undefined;
  let draftModeSecret = getPagesPreviewModeId();
  const prerenderSecret =
    process.env.__VINEXT_SHARED_PRERENDER_SECRET ?? randomBytes(32).toString("hex");
  let revalidateSecret = process.env.__VINEXT_SHARED_REVALIDATE_SECRET;
  // Authenticates the middleware context hybrid dev forwards to the App Router.
  const devForwardedMiddlewareContextKey = randomBytes(32).toString("hex");
  let previewBuildCredentials: PreviewBuildCredentials | undefined;
  // Server environments whose rendered chunks import the build values leaf
  // module, so generateBundle emits it there.
  const environmentsImportingBuildValues = new WeakSet<object>();
  // Server values that differ on every build. Builds read them from one leaf
  // module (see build/build-values-module.ts) so they rename no other chunk.
  const getPerBuildServerValues = (): Record<string, string> => {
    const values: Record<string, string> = {};
    // On-demand ISR revalidation secret — baked SERVER-ONLY (never reaches the
    // browser bundle) so every server bundle, and therefore every Workers
    // isolate, shares the exact same value. This makes `res.revalidate()`'s
    // cross-isolate loopback authenticate correctly where a per-process
    // random secret would mismatch. Generated once by the top-level build
    // lifecycle and read at runtime by `getRevalidateSecret()` in
    // `server/isr-cache.ts`. Dev and programmatic builds use the
    // process-shared runtime fallback.
    if (revalidateSecret) values.__VINEXT_REVALIDATE_SECRET = revalidateSecret;
    values.__VINEXT_BUILD_ID = nextConfig.buildId;
    if (rscCompatibilityId) values.__VINEXT_RSC_COMPATIBILITY_ID = rscCompatibilityId;
    if (rscBuildIdentity) values.__VINEXT_RSC_BUILD_IDENTITY = rscBuildIdentity;
    values.__VINEXT_DRAFT_MODE_SECRET = draftModeSecret;
    values.__VINEXT_PRERENDER_SECRET = prerenderSecret;
    if (previewBuildCredentials) {
      values.__VINEXT_PREVIEW_MODE_ID = previewBuildCredentials.id;
      values.__VINEXT_PREVIEW_MODE_SIGNING_KEY = previewBuildCredentials.signingKey;
      values.__VINEXT_PREVIEW_MODE_ENCRYPTION_KEY = previewBuildCredentials.encryptionKey;
    }
    return values;
  };
  // Per-plugin-instance binding of the Sass-aware CSS Modules Loader. The
  // `config` hook injects `Loader` as `css.modules.Loader` and
  // `configResolved` binds the resolved config, so multiple Vite builds in
  // one process never preprocess `composes` deps with another build's config.
  const sassComposesLoader = createSassAwareFileSystemLoader();

  let rscActionOwnerRoutes: Awaited<ReturnType<typeof appRouter>> | null = null;
  let rscActionOwnerSharedRoots: string[] = [];
  let clientReferenceRoutes: Awaited<ReturnType<typeof appRouter>> | null = null;
  // The client build's client reference modules, with the keys each registers.
  let clientReferenceModules: ReadonlyMap<string, readonly string[]> | null = null;
  let clientReferenceAlwaysRenderedFiles: string[] = [];
  let clientReferenceRoutelessFiles: string[] = [];
  // App routes whose fonts the route font manifest scopes, in dev and build,
  // and the keys of the modules that load fonts.
  let fontOwnerRoutes: Awaited<ReturnType<typeof appRouter>> | null = null;
  let fontOwnerGlobalNotFoundFiles: string[] = [];
  const fontOwnerKeys = new Set<string>();
  // The CSS modules of the App Router's server font calls — see src/plugins/font-css.ts
  const fontCss = { store: createFontCssStore(), fontUtilsPath: _fontUtilsShimPath };
  const serverEntryKindsByEnvironment = new Map<string, Set<string>>();
  // The dev environments whose runner loads Pages Router pages directly,
  // by identity: `server.restart()` creates fresh environments, and the old
  // server keeps running if the restart fails.
  const pagesDevEnvironments = new WeakSet<object>();
  const serverRuntimeOutputDirs = new Set<string>();

  function recordServerEntryLoad(environmentName: string | undefined, id: string): void {
    if (!environmentName) return;
    let entries = serverEntryKindsByEnvironment.get(environmentName);
    if (!entries) {
      entries = new Set();
      serverEntryKindsByEnvironment.set(environmentName, entries);
    }
    entries.add(id);
  }

  // Resolve shim paths - works both from source (.ts) and built (.js).
  const shimsDir = path.resolve(__dirname, "shims");
  // resolve.alias target for next/image, its public facade. The alias keeps
  // every dep optimizer on the shim; vinext:config sends it to the RSC entry
  // in that environment.
  const nextImageAliasTarget = toSlash(path.join(shimsDir, publicNextShimModule("image")));
  const nextImageAliasTargetRE = new RegExp(
    `^${nextImageAliasTarget.split("/").map(escapeRegExp).join("[\\\\/]")}$`,
  );
  // Whether a resolve.alias entry ahead of vinext's takes next/image. Set in
  // configResolved.
  let nextImageAliasedByUser = false;

  // Rolldown stores module IDs as canonicalized filesystem paths
  // (fs.realpathSync.native) with forward slashes, so we must canonicalize
  // anything we ask the module graph for — including the separator
  // normalization (toSlash), since tryRealpathSync wraps realpathSync.native,
  // which keeps backslashes on Windows.
  // Kept until the next environment build starts, a watched file changes or
  // the config is resolved again (vinext:canonical-paths-cache).
  const canonicalPaths = createCanonicalPathCache();
  const canonicalize = canonicalPaths.canonicalize;
  // Owned by this vinext() instance and cleared on each config resolution
  // (an inline plugin survives server.restart()). Also used by the middleware
  // export and server-only checks, which run on every module id.
  const pageTransformCanonicalPaths = new Map<string, string>();
  const canonicalizePageTransformPath = (modulePath: string): string => {
    const cached = pageTransformCanonicalPaths.get(modulePath);
    if (cached) return cached;
    const canonicalPath = canonicalize(modulePath);
    pageTransformCanonicalPaths.set(modulePath, canonicalPath);
    return canonicalPath;
  };
  // The target paths of the app/ files Next.js reads static info for: the
  // pages and route handlers it discovers outside private folders, and the
  // layouts above a page. Rebuilt whenever the route scan is, which skips
  // symlinked directories, so the walk does too.
  let appEntryTargets: {
    routes: Awaited<ReturnType<typeof appRouter>>;
    targets: Set<string>;
  } | null = null;
  const getAppEntryTargets = async (): Promise<Set<string>> => {
    const routes = await appRouter(appDir, nextConfig?.pageExtensions, fileMatcher);
    if (appEntryTargets?.routes === routes) return appEntryTargets.targets;
    const targets = new Set<string>();
    // Returns whether `dir` holds a page.
    const walk = (dir: string): boolean => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return false;
      }
      let hasPage = false;
      const layouts: string[] = [];
      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!entry.name.startsWith("_") && walk(file)) hasPage = true;
        } else if (fileMatcher.isAppRouterRoute(file)) {
          targets.add(canonicalizePageTransformPath(file));
        } else if (fileMatcher.isAppRouterPage(file)) {
          hasPage = true;
          targets.add(canonicalizePageTransformPath(file));
        } else if (fileMatcher.isAppLayoutFile(file)) {
          layouts.push(file);
        }
      }
      if (hasPage) {
        for (const layout of layouts) targets.add(canonicalizePageTransformPath(layout));
      }
      return hasPage;
    };
    walk(appDir);
    appEntryTargets = { routes, targets };
    return targets;
  };
  const isWithinPagesDirectory = (modulePath: string): boolean =>
    modulePath === pagesDir ||
    modulePath.startsWith(`${pagesDir}/`) ||
    modulePath === canonicalPagesDir ||
    modulePath.startsWith(`${canonicalPagesDir}/`);
  const validateAppSegmentRevalidateModule = async (
    code: string,
    id: string,
    command: "build" | "serve",
  ): Promise<void> => {
    if (!hasAppDir) return;
    const modulePath = stripViteModuleQuery(id);
    const check = command === "build" ? "build" : "dev";
    if (isAppSegmentConfigFile(appDir, modulePath, fileMatcher)) {
      validateAppSegmentRevalidate(code, appDir, modulePath, check);
      return;
    }
    // A `default` file is a segment only where the route graph renders it as
    // a fallback, as on Next's `__DEFAULT__` branches.
    if (fileMatcher.isAppDefaultFile(modulePath)) {
      const routes = await appRouter(appDir, nextConfig?.pageExtensions, fileMatcher);
      if (
        collectAppDefaultSegmentPaths(routes, (filePath) =>
          fileMatcher.isAppDefaultFile(filePath),
        ).has(modulePath)
      ) {
        validateAppSegmentRevalidate(code, appDir, modulePath, check);
      }
      return;
    }
    // Next re-exports a dynamic metadata route's config (sitemap.ts,
    // robots.ts, icon.tsx, ...) into an App Route, so it's checked too.
    // `robots` and `manifest` are metadata routes only directly under `app/`,
    // as in Next's isMetadataRouteFile(), not inside a route group or slot.
    const metadataRoute = scanMetadataFiles(appDir, fileMatcher.extensions).find(
      (route) =>
        route.isDynamic &&
        route.filePath === modulePath &&
        (METADATA_FILE_MAP[route.type]?.nestable !== false || path.dirname(modulePath) === appDir),
    );
    if (metadataRoute) {
      validateAppSegmentRevalidate(code, appDir, modulePath, check, metadataRoute.servedUrl);
    }
  };

  const isApiPage = (canonicalId: string): boolean => {
    const relativePath = fileMatcher.stripExtension(canonicalId.slice(canonicalPagesDir.length));
    return relativePath === "/api" || relativePath.startsWith("/api/");
  };
  /**
   * Canonical paths of the pages the Pages Router serves (not API routes) and
   * its root `_app`, `_document` and `_error`: the modules Next.js compiles in
   * the client layer for `assert_client_graph`. A symlinked page is listed by
   * its real path, which is its module id.
   */
  const getPagesClientRoots = async (): Promise<ReadonlySet<string>> => {
    if (!hasPagesDir) return new Set();
    const routes = await pagesRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher);
    const roots = new Set<string>();
    for (const route of routes) {
      if (route.pattern === "/api" || route.pattern.startsWith("/api/")) continue;
      roots.add(toSlash(route.filePath));
    }
    for (const name of ["_app", "_document", "_error"]) {
      const filePath = findFileWithExts(pagesDir, name, fileMatcher);
      if (filePath) roots.add(toSlash(filePath));
    }
    return roots;
  };
  // Shim alias map — populated in config(), used by resolveId() for .js variants
  let nextShimMap: Record<string, string> = {};
  // VINEXT_OPTIMIZE_DEPS_EXCLUDE plus every bare specifier vinext resolves to
  // its own modules — populated in config() alongside nextShimMap.
  let shimOptimizeDepsExclude: readonly string[] = VINEXT_OPTIMIZE_DEPS_EXCLUDE;
  // The rsc optimizer excludes asked for before @vitejs/plugin-rsc adds its
  // framework packages: the app's, earlier plugins' and vinext's own. Set in
  // config(), read in configResolved() (cloudflare/vinext#2813).
  let explicitRscOptimizeDepsExclude: ReadonlySet<string> = new Set();
  // Server optimizers pre-bundle for platform "node" (or "neutral" on
  // Cloudflare), where Vite keeps require() calls to excluded ids instead of
  // turning them into imports as it does for the browser. A CommonJS library's
  // require("next/headers") would then load real Next or fail in the Worker.
  const createShimRequirePlugin = () =>
    esmExternalRequirePlugin({ external: [...shimOptimizeDepsExclude] });

  /**
   * Generate the virtual SSR server entry module.
   * This is the entry point for `vite build --ssr`.
   */
  async function generateServerEntry(configuredPublicDir: string | false): Promise<string> {
    const publicFiles =
      isServeCommand && devPublicFileRoutes
        ? [...devPublicFileRoutes].sort()
        : scanPublicFileRoutes(root, configuredPublicDir === "" ? false : configuredPublicDir);
    return _generateServerEntry(
      pagesDir,
      nextConfig,
      fileMatcher,
      middlewarePath,
      instrumentationPath,
      publicFiles,
      {
        devFontOwners: isServeCommand,
        nodeOpenTelemetryLoader: registerNodeOpenTelemetryLoader,
      },
    );
  }

  async function generatePagesRequestEntry(configuredPublicDir: string | false): Promise<string> {
    const publicFiles =
      isServeCommand && devPublicFileRoutes
        ? [...devPublicFileRoutes].sort()
        : scanPublicFileRoutes(root, configuredPublicDir === "" ? false : configuredPublicDir);
    return _generatePagesRequestEntry(
      pagesDir,
      nextConfig,
      fileMatcher,
      middlewarePath,
      instrumentationPath,
      publicFiles,
    );
  }

  function generatePagesResponseEntry(): Promise<string> {
    return _generatePagesResponseEntry(
      pagesDir,
      nextConfig,
      fileMatcher,
      middlewarePath,
      instrumentationPath,
      isServeCommand,
    );
  }

  /**
   * Generate the virtual client hydration entry module.
   * This is the entry point for `vite build` (client bundle).
   *
   * It maps route patterns to dynamic imports of page modules so Vite
   * code-splits each page into its own chunk. At runtime it reads
   * __NEXT_DATA__ to determine which page to hydrate.
   */
  async function generateClientEntry(): Promise<string> {
    // In a hybrid Pages + App Router build, expose the App Router prefetch
    // manifest to the Pages Router client entry so `<Link>`s and
    // `Router.prefetch` can mark App Router targets on `Router.components`
    // with `{ __appRouter: true }`. See `pages-client-entry.ts` and issue
    // #1526 for the Next.js parity rationale.
    const appRoutes = hasAppDir
      ? await appRouter(appDir, nextConfig?.pageExtensions, fileMatcher)
      : [];
    return _generateClientEntry(pagesDir, nextConfig, fileMatcher, {
      appPrefetchRoutes: toLinkPrefetchRoutes(appRoutes),
      appRouteHandlers: toHashedRouteHandlerRoutes(appRoutes),
      clientRouterFilterIntercepts: toClientRouterFilterInterceptPrefixes(appRoutes),
      instrumentationClientPath,
      middlewareMatcher: middlewarePath
        ? extractMiddlewareMatcherConfig(middlewarePath)
        : undefined,
      reactPreamble: options.react !== false,
    });
  }

  async function writeRouteTypes(): Promise<void> {
    await generateRouteTypes({
      root,
      appDir: hasAppDir ? appDir : null,
      pageExtensions: nextConfig.pageExtensions,
      cacheLife: nextConfig.cacheLife,
      typedRoutes: nextConfig.typedRoutes,
      redirects: nextConfig.redirects,
      rewrites: nextConfig.rewrites,
    });
  }

  // Auto-register @vitejs/plugin-rsc when App Router is detected.
  // Check eagerly at call time using the same heuristic as config().
  // Must mirror the full detection logic: check {base}/app then {base}/src/app.
  const autoRsc = options.rsc !== false;
  const earlyRoot = earlyViteCliInvocation?.root ?? process.cwd();
  const earlyBaseDir = path.resolve(earlyRoot, options.appDir ?? ".");
  // One Next.js SWC compiler for styled-jsx and `compiler.emotion`.
  const nextSwcLoader = createNextSwcLoader(earlyBaseDir, {
    getTsconfigPath: () => nextConfig?.typescript.tsconfigPath,
  });
  const emotionPluginOptions = {
    loader: nextSwcLoader,
    getEmotion: () => nextConfig?.emotion,
    getTranspilePackages: () => nextConfig?.turbopackTranspilePackages ?? [],
  };
  const earlyAppDirExists =
    !options.disableAppRouter &&
    (fs.existsSync(path.join(earlyBaseDir, "app")) ||
      fs.existsSync(path.join(earlyBaseDir, "src", "app")));

  // IMPORTANT: Resolve @vitejs/plugin-rsc subpath imports from the user's
  // project root, not from vinext's own package location. When vinext is
  // installed via symlink (npm file: deps, pnpm workspace:*), a bare
  // import() resolves from vinext's realpath, which can find a different
  // copy of the RSC plugin (and transitively a different copy of vite).
  // This causes instanceof RunnableDevEnvironment checks to fail at
  // runtime because the Vite server and the RSC plugin end up with
  // different class identities. Resolving from the project root ensures a
  // single shared vite instance.
  //
  // Pre-resolve the plugins eagerly so all import() calls in this module use
  // consistent resolution.
  let resolvedRscPath: string | null = null;
  let rscPluginModulePromise: Promise<typeof import("@vitejs/plugin-rsc")> | null = null;
  // vinext's plugins for every browser worker bundle: Vite's web workers and
  // vinext's service workers. Next.js compiles both with the client module
  // options. `mainConfig` is the client config, for service worker builds,
  // which run outside Vite's worker pipeline.
  const workerBundlePlugins = (mainConfig?: ResolvedConfig): PluginOption[] => [
    createWorkerImageImportsPlugin({ deploymentId: nextConfig.deploymentId }),
    // Imports between a worker's own chunks carry `?dpl=` too, as Turbopack
    // requests every `/_next/` file with it.
    createDeploymentIdChunkImportsPlugin(() => nextConfig?.deploymentId, { worker: true }),
    createWorkerServerOnlyImportsPlugin(),
    createClientGraphServerApisPlugin({
      getAppDir: () => (hasAppDir ? canonicalize(appDir) : null),
      worker: true,
    }),
    ...(rscPluginModulePromise && resolvedRscPath
      ? [
          createWorkerUseServerPlugins({
            rscPluginModule: rscPluginModulePromise,
            rscPluginPath: resolvedRscPath,
            mainConfig,
          }),
        ]
      : []),
  ];
  // The app's own `worker.plugins`, which service worker builds apply like
  // Vite's web worker bundles do.
  let appWorkerPlugins: (() => PluginOption[]) | undefined;
  // Prefer the user's project graph so vinext shares the app's Vite/plugin
  // instances. In source/workspace development, test fixtures may not declare
  // peer deps explicitly, so fall back to vinext's own install location.
  resolvedRscPath = resolveOptionalDependency(earlyBaseDir, "@vitejs/plugin-rsc");
  if (earlyAppDirExists && resolvedRscPath) assertPluginRscVersion(resolvedRscPath);

  // If app/ exists and auto-RSC is enabled, create a lazy Promise that
  // resolves to the configured RSC plugin array. Vite's asyncFlatten
  // will resolve this before processing the plugin list.
  let rscPluginPromise: Promise<Plugin[]> | null = null;
  let manualUseCachePluginPromise: Promise<Plugin[]> | null = null;
  let manualInlineServerActionPluginPromise: Promise<Plugin> | null = null;
  const serverActionBoundArgsRuntime = pathToFileURL(
    resolveShimModulePath(shimsDir, "server-action-bound-args"),
  ).href;
  // Set by the config hook once `.env` files are loaded. @vitejs/plugin-rsc
  // reads `defineEncryptionKey` in its configEnvironment hook, which runs
  // after every config hook.
  const rscPluginOptions: RscPluginOptions = {
    entries: {
      rsc: VIRTUAL_RSC_ENTRY,
      ssr: VIRTUAL_APP_SSR_ENTRY,
      client: VIRTUAL_APP_BROWSER_ENTRY,
    },
  };
  let serverActionsEncryptionKey: string | undefined;
  if (earlyAppDirExists && autoRsc) {
    if (!resolvedRscPath) {
      throw new Error(
        "vinext: App Router detected but @vitejs/plugin-rsc is not installed.\n" +
          "Run: " +
          detectPackageManager(process.cwd()) +
          " @vitejs/plugin-rsc",
      );
    }
    const rscImport = import(pathToFileURL(resolvedRscPath).href);
    rscPluginModulePromise = rscImport;
    rscPluginPromise = rscImport
      .then(async (mod) => {
        const rsc = mod.default;
        const plugins: Plugin[] = rsc(rscPluginOptions);
        const [useCachePlugins, inlineServerActionPlugin] = await Promise.all([
          createUseCacheCallablePlugin({
            projectRoot: earlyBaseDir,
            cacheRuntime: pathToFileURL(resolveShimModulePath(shimsDir, "cache-callable-runtime"))
              .href,
            getEncryptionKey: () => serverActionsEncryptionKey,
            hasPagesRouter: () => hasPagesDir,
          }),
          // Binds each inline Server Action's encrypted captures to its own
          // action id; it runs before `rsc:use-server`, which would hoist the
          // same functions without the id.
          createInlineServerActionPlugin({
            projectRoot: earlyBaseDir,
            boundArgsRuntime: serverActionBoundArgsRuntime,
          }),
        ]);
        const useServerIndex = plugins.findIndex((plugin) => plugin.name === "rsc:use-server");
        if (useServerIndex === -1) {
          throw new Error("vinext: Failed to locate @vitejs/plugin-rsc use-server plugin.");
        }
        plugins.splice(useServerIndex, 0, ...useCachePlugins, inlineServerActionPlugin);
        return plugins.map(scopeRscPlugin);
      })
      .catch((cause) => {
        throw new Error("vinext: Failed to load @vitejs/plugin-rsc.", {
          cause,
        });
      });
  } else if (earlyAppDirExists && resolvedRscPath) {
    rscPluginModulePromise = import(pathToFileURL(resolvedRscPath).href);
    manualUseCachePluginPromise = createUseCacheCallablePlugin({
      projectRoot: earlyBaseDir,
      cacheRuntime: pathToFileURL(resolveShimModulePath(shimsDir, "cache-callable-runtime")).href,
      allowMissingRsc: true,
      hasPagesRouter: () => hasPagesDir,
    });
    manualInlineServerActionPluginPromise = createInlineServerActionPlugin({
      projectRoot: earlyBaseDir,
      boundArgsRuntime: serverActionBoundArgsRuntime,
      allowMissingRsc: true,
    });
  }

  async function resolveHasServerActions(
    config: Pick<ResolvedConfig, "command" | "plugins">,
  ): Promise<boolean> {
    if (config.command !== "build" || !rscPluginModulePromise) return true;

    const { getPluginApi } = await rscPluginModulePromise;
    const pluginApi = getPluginApi(config);
    if (!pluginApi || pluginApi.manager.isScanBuild) return true;
    return pluginApi.manager.serverReferences.metaMap.size > 0;
  }

  /**
   * Production map from each canonical server-reference id to its Edge copy's,
   * for action dispatch from an Edge route (server/app-server-action-runtime.ts).
   */
  async function resolveServerActionRuntimeMap(
    config: Pick<ResolvedConfig, "command" | "plugins">,
  ): Promise<Record<string, string>> {
    if (config.command !== "build" || !rscPluginModulePromise) return {};

    const { getPluginApi } = await rscPluginModulePromise;
    const pluginApi = getPluginApi(config);
    if (!pluginApi || pluginApi.manager.isScanBuild) return {};
    registerAppRouteRuntimeServerReferences(
      pluginApi.manager.serverReferences,
      edgeServerReferenceImportIds,
    );
    return createAppRouteRuntimeServerReferenceMap(pluginApi.manager.serverReferences);
  }

  const configuredReactOptions =
    options.react && options.react !== true ? options.react : undefined;
  const reactOptions = configuredReactOptions;

  let reactPluginPromise: Promise<PluginOption[]> | null = null;
  let reactCompilerPluginPromise: Promise<PluginOption[]> | null = null;
  if (options.react !== false) {
    const resolvedReactPath = resolvePluginReactPath(earlyBaseDir);
    if (!resolvedReactPath) {
      throw new Error(
        "vinext: @vitejs/plugin-react is not installed.\n" +
          "Run: " +
          detectPackageManager(process.cwd()) +
          " @vitejs/plugin-react",
      );
    }
    // Wrap only the dynamic import: errors raised while assembling the plugin
    // list (such as the compiler support check below) carry their own
    // actionable instructions and must not be relabeled as an import failure.
    const reactImport = import(pathToFileURL(resolvedReactPath).href).catch((cause) => {
      throw new Error("vinext: Failed to load @vitejs/plugin-react.", { cause });
    });
    const allReactPlugins = reactImport.then((mod) => {
      const react = (mod as VitePluginReactModule).default;
      const limitToCommand = (plugin: Plugin, command: "serve" | "build"): Plugin => {
        const originalApply = plugin.apply;
        return {
          ...plugin,
          apply(config, env) {
            if (env.command !== command) return false;
            if (!originalApply) return true;
            if (typeof originalApply === "function") {
              return originalApply(config, env);
            }
            return originalApply === env.command;
          },
        };
      };
      const resolvedBuildPlugins = react(reactOptions);
      if (
        isReactCompilerRequested(configuredReactOptions) &&
        !hasReactCompilerPlugin(resolvedBuildPlugins)
      ) {
        throw new Error(reactCompilerUnsupportedMessage(detectPackageManager(process.cwd())));
      }
      const buildPlugins = resolvedBuildPlugins.map((plugin) =>
        limitToCommand(plugin as Plugin, "build"),
      );
      const hasConfiguredReactInclude =
        configuredReactOptions !== undefined &&
        Object.prototype.hasOwnProperty.call(configuredReactOptions, "include");
      const serveOptions = hasConfiguredReactInclude
        ? reactOptions
        : { ...reactOptions, include: /\.(?:[tj]sx?|mdx)$/i };
      const servePlugins = react(serveOptions).map((plugin) =>
        limitToCommand(plugin as Plugin, "serve"),
      );
      return [...buildPlugins, ...servePlugins];
    });
    // The React Compiler plugin is registered separately, after
    // `vinext:jsx-in-js`. Every other plugin in the group keeps its original
    // position so user-configured transforms still see the untouched source.
    reactPluginPromise = allReactPlugins.then((plugins) =>
      plugins.filter((plugin) => !isReactCompilerPlugin(plugin)),
    );
    reactCompilerPluginPromise = allReactPlugins.then((plugins) =>
      plugins.filter(isReactCompilerPlugin),
    );
  }

  const imageImportDimCache = new Map<string, StaticImageMeta>();
  const staticImageAssets = new Map<string, { fileName: string; source: Buffer }>();
  const staticImageImportsByModule = new Map<string, Set<string>>();
  const writtenStaticImageFiles = new Set<string>();

  /**
   * The module of a static image import's or `type: "asset"` module's URL,
   * for the app's dev server or build (`command`). The image imports plugin
   * loads it, and so does a loader's `this.importModule`, whose evaluation
   * runs in a dev environment of its own even during a build.
   */
  function staticImageUrlModule(imagePath: string, command: "serve" | "build"): string {
    if (command === "serve") {
      // Never a data URL: Next serves every static image import and
      // `type: "asset"` module as a file, in dev as in the build (Vite
      // would inline a small SVG). Vite adds no HMR timestamp to a
      // `?no-inline` URL, so the content hash versions it, as Next's
      // hashed media names do. The deployment suffix is Next's
      // `NEXT_CLIENT_ASSET_SUFFIX`, as the build adds it.
      const version = createHash("sha256")
        .update(fs.readFileSync(imagePath))
        .digest("hex")
        .slice(0, 8);
      const deploymentId = nextConfig?.deploymentId;
      const suffix = `v=${version}${deploymentId ? `&dpl=${deploymentId}` : ""}`;
      return (
        `import url from ${JSON.stringify(imagePath + "?url&no-inline")}; ` +
        `export default url + (url.includes("?") ? "&" : "?") + ${JSON.stringify(suffix)};`
      );
    }

    const asset = createStaticImageAsset(imagePath);
    staticImageAssets.set(imagePath, asset);

    const builtFileName = `${resolveAssetsDir(nextConfig.assetPrefix)}/${asset.fileName}`;
    return `export default ${JSON.stringify(
      renderVinextBuiltUrl(builtFileName, nextConfig.assetPrefix, nextConfig.deploymentId),
    )};`;
  }

  // Shared state for the MDX proxy plugin. We auto-inject @mdx-js/rollup when
  // MDX is detected in app/pages during config(), and lazily on first plain
  // .mdx transform for MDX that only enters the graph via import.meta.glob.
  let mdxDelegate: Plugin | null = null;
  // Cached across calls — only the first invocation's `reason` affects logging.
  // This is correct because config() always runs before transform() in the same build.
  let mdxDelegatePromise: Promise<Plugin | null> | null = null;
  let hasUserMdxPlugin = false;
  let warnedMissingMdxPlugin = false;

  async function ensureMdxDelegate(reason: "detected" | "on-demand"): Promise<Plugin | null> {
    // Reuse the auto-injected delegate once it has been created.
    // If the user registered their own MDX plugin and `mdxDelegate` is still null,
    // return null here so transform() falls through without handling the file and
    // the user's plugin can process the .mdx module later in the pipeline.
    // Note: hasUserMdxPlugin is set during config(), which runs before transform().
    if (mdxDelegate || hasUserMdxPlugin) return mdxDelegate;
    if (!mdxDelegatePromise) {
      mdxDelegatePromise = (async () => {
        try {
          const mdxRollup = await import("@mdx-js/rollup");
          const mdxFactory = (mdxRollup.default ?? mdxRollup) as (
            options: Record<string, unknown>,
          ) => Plugin;
          const mdxOpts: Record<string, unknown> = {};
          if (nextConfig.mdx) {
            if (nextConfig.mdx.remarkPlugins) mdxOpts.remarkPlugins = nextConfig.mdx.remarkPlugins;
            if (nextConfig.mdx.rehypePlugins) mdxOpts.rehypePlugins = nextConfig.mdx.rehypePlugins;
            if (nextConfig.mdx.recmaPlugins) mdxOpts.recmaPlugins = nextConfig.mdx.recmaPlugins;
          }
          const delegate = mdxFactory(mdxOpts);
          mdxDelegate = delegate;
          if (reason === "detected") {
            if (nextConfig.mdx) {
              console.log(
                "[vinext] Auto-injected @mdx-js/rollup with remark/rehype plugins from next.config",
              );
            } else {
              console.log("[vinext] Auto-injected @mdx-js/rollup for MDX support");
            }
          } else {
            console.log("[vinext] Auto-injected @mdx-js/rollup for on-demand MDX support");
          }
          return delegate;
        } catch {
          // Only warn during "detected" path (MDX files in app/pages at config time).
          // For "on-demand" (MDX encountered during transform), the error thrown
          // in transform() is more actionable and immediate. Avoid double messaging.
          if (reason === "detected" && !warnedMissingMdxPlugin) {
            warnedMissingMdxPlugin = true;
            console.warn(
              "[vinext] MDX files detected but @mdx-js/rollup is not installed. " +
                "Install it with: " +
                detectPackageManager(process.cwd()) +
                " @mdx-js/rollup",
            );
          }
          return null;
        }
      })();
    }
    return mdxDelegatePromise;
  }

  // `turbopack.rules` and the `webpack()` callback's `module.rules` loaders,
  // through one loader runner — see src/plugins/webpack-loaders.ts. The
  // getters guard `nextConfig`, which unit harnesses call hooks without.
  const webpackLoadersPlugin = createWebpackLoadersPlugin({
    getRoot: () => root,
    getTurbopackRules: () => nextConfig?.turbopackRules ?? [],
    getWebpackRules: () => nextConfig?.webpackLoaderRules ?? { client: [], server: [] },
    getTranspiledPackages: () => nextConfig?.turbopackTranspilePackages ?? [],
    // A `type: "asset"` module's file is emitted like a static image import's.
    onAsset: (id, file) => staticImageImportsByModule.set(id, new Set([file])),
    loadAssetUrl: staticImageUrlModule,
    getEmptyAliases: () => nextConfig?.emptyAliases ?? [],
  });

  const mdxProxyPlugin: Plugin = {
    name: "vinext:mdx",
    enforce: "pre",
    transform: {
      // Plain MDX, and an Edge route's own copy, whose only query is vinext's
      // runtime qualifier (cloudflare/vinext#2935). Other queries (`?raw`,
      // `?url`) keep their asset meaning.
      filter: {
        id: {
          include: /\.mdx(?:\?[^#]*)?$/i,
          exclude: /\?(?!__vinext_app_runtime=(?:edge|nodejs)$)/,
        },
      },
      async handler(code, id, options) {
        const canonicalId = withoutAppRouteRuntime(id);
        if (canonicalId.includes("?")) return null;
        // A loader rule already made this module a script.
        if (webpackLoadersPlugin.api.retypedModule(this.environment, id)) return null;
        const delegate = mdxDelegate ?? (await ensureMdxDelegate("on-demand"));
        if (delegate?.transform) {
          const hook = delegate.transform;
          const transform = typeof hook === "function" ? hook : hook.handler;
          return transform.call(this, code, canonicalId, options);
        }

        if (!hasUserMdxPlugin) {
          throw new Error(
            `[vinext] Encountered MDX module ${id} but no MDX plugin is configured. ` +
              `Install @mdx-js/rollup or register an MDX plugin manually.`,
          );
        }
      },
    },
  };

  const mdxConfigProxyPlugin: Plugin = {
    name: "vinext:mdx-config",
    enforce: "pre",
    config(config, env) {
      if (!mdxDelegate?.config) return;
      const hook = mdxDelegate.config;
      const fn = typeof hook === "function" ? hook : hook.handler;
      return fn.call(this, config, env);
    },
  };

  const cachedConsumerConditionTransform = createTransformCache<string, PureTransformOutput>();
  // `vinext:jsx-in-js` passes fixed options and no tsconfig, so its output
  // depends only on the id and source. Share it across environments and the
  // scan and build passes.
  const cachedJsxInJsTransform = createTransformCache<
    undefined,
    Promise<{ code: string; map: Awaited<ReturnType<typeof transformWithOxc>>["map"] }>
  >();

  // vite-plugin-commonjs calls its user filter synchronously, before its first
  // async boundary, but the filter itself receives only an id. Bridge the
  // current Vite environment into that call without creating per-environment
  // plugin instances: environment plugins cannot run the configResolved hook
  // that vite-plugin-commonjs requires to initialize its resolver.
  let transformProjectLocalCommonJs = false;
  let transformBundledCommonJsDependencies = false;
  const commonJsPlugin = commonjs({
    filter(id: string) {
      // vite-plugin-commonjs's optimizeDeps pre-bundle plugin calls this filter
      // directly, without the transform wrapper below. Reject vinext's own
      // runtime there too: its inlined dependencies (dist/deps) are already ESM,
      // and a second export facade breaks the whole dependency scan.
      if (isPathInside(__dirname, toSlash(stripViteModuleQuery(id)))) return false;
      return commonjsTransformFilter(
        id,
        transformProjectLocalCommonJs,
        transformBundledCommonJsDependencies,
        importMetaUrlCapability.isBundledCommonJsDependencyId,
      );
    },
  });
  const commonJsTransform = commonJsPlugin.transform;
  if (typeof commonJsTransform === "function") {
    const environmentAwareCommonJsTransform: typeof commonJsTransform = function (
      code,
      id,
      ...args
    ) {
      const normalizedId = toSlash(stripViteModuleQuery(id));
      const nitroServicePath =
        this.environment.name === "nitro" && nitroBuildDir && normalizedId.endsWith("/entry.js")
          ? path.relative(path.join(canonicalize(nitroBuildDir), "vite/services"), normalizedId)
          : "";
      // Nitro service entries are already bundled ESM. Inlined CommonJS
      // wrappers must not make vite-plugin-commonjs add a second default export.
      if (/^[^/]+\/entry\.js$/.test(nitroServicePath)) return null;

      // The published runtime and its inlined dependencies were already
      // converted to ESM by tsdown. Workspace links resolve them outside
      // node_modules, where vite-plugin-commonjs would otherwise process them
      // again and can append a duplicate default export.
      if (isPathInside(__dirname, toSlash(stripViteModuleQuery(id)))) return null;

      // The independent optimizeDeps Rolldown build already converted these
      // files to ESM. Running vite-plugin-commonjs over its output would append
      // a second export facade (including a duplicate default export).
      if (
        this.environment.mode === "dev" &&
        (this.environment as DevEnvironment).depsOptimizer?.isOptimizedDepFile(id)
      ) {
        return null;
      }
      const isDev = this.environment.mode === "dev";
      const isServer = this.environment.config.consumer === "server";
      const bundledDependency =
        isDev &&
        isServer &&
        (code.includes("__filename") || code.includes("__dirname")) &&
        importMetaUrlCapability.isBundledCommonJsDependencyId(id);
      const projectLocal =
        !bundledDependency && !id.includes("/node_modules/") && !id.includes("\\node_modules\\");
      // vite-plugin-commonjs strips comments from the whole module before it
      // consults its filter, then parses it with acorn. Apply the same filter
      // decision up front so modules it never transforms skip both passes.
      const userCondition = commonjsTransformFilter(
        id,
        projectLocal && isDev,
        bundledDependency,
        importMetaUrlCapability.isBundledCommonJsDependencyId,
      );
      if (userCondition === false) return null;
      if (userCondition !== true && id.includes("node_modules")) return null;
      const previousProjectLocal = transformProjectLocalCommonJs;
      const previous = transformBundledCommonJsDependencies;
      transformProjectLocalCommonJs = projectLocal && isDev;
      transformBundledCommonJsDependencies = bundledDependency;
      // A build keeps `require()` calls inside functions lazy, as webpack and
      // Turbopack do: Rolldown bundles them, so vite-plugin-commonjs must not
      // hoist them (see src/plugins/lazy-require.ts).
      const lazyRequireCode = isDev ? null : maskFunctionScopedRequires(code, id);
      let result: ReturnType<typeof commonJsTransform>;
      try {
        // Do not await here: the filter is consulted synchronously while this
        // environment-scoped flag is set. The remaining async transform work
        // does not read it, so concurrent module transforms cannot cross-talk.
        result = commonJsTransform.call(this, lazyRequireCode ?? code, id, ...args);
      } finally {
        transformProjectLocalCommonJs = previousProjectLocal;
        transformBundledCommonJsDependencies = previous;
      }
      return Promise.resolve(result).then((output) => {
        if (typeof output !== "object" || typeof output?.code !== "string") {
          return output;
        }
        const transformed = {
          ...output,
          code: lazyRequireCode === null ? output.code : restoreFunctionScopedRequires(output.code),
        };
        const stripped = stripEsmCommonJsExportFacade(transformed.code);
        if (stripped !== undefined) return { ...transformed, code: stripped };
        // `module.exports = { foo }` exports `foo` to a named import, as in
        // Next.js; the plugin's facade only has `exports.foo = …` names.
        const named = addCommonJsNamedExports(code, transformed.code, id);
        return named === undefined ? transformed : { ...transformed, code: named };
      });
    };
    // Modules without any syntax vite-plugin-commonjs could rewrite never
    // reach JavaScript, so it does not strip and parse them for nothing.
    commonJsPlugin.transform = {
      filter: { code: { include: COMMONJS_SYNTAX_CODE_FILTER } },
      handler: environmentAwareCommonJsTransform,
    };
  }

  const buildLifecyclePlugins = createBuildLifecyclePlugins({
    isEnabled: (builder) =>
      buildLifecycleEnabled &&
      builder.config.build.write !== false &&
      !builder.config.build.lib &&
      (buildLifecycleInvocation !== undefined ||
        (!builder.config.build.watch &&
          !builder.config.build.ssr &&
          getBuildBundlerOptions(builder.config.build)?.input === undefined)),
    onComplete: () => buildLifecycleInvocation?.onComplete?.(),
    shouldDeferPostBuild: () => buildLifecycleInvocation !== undefined,
    shouldPrepare: (config) =>
      buildLifecycleEnabled &&
      config.build?.write !== false &&
      !config.build?.lib &&
      (buildLifecycleInvocation !== undefined ||
        (!config.build?.watch &&
          !config.build?.ssr &&
          getBuildBundlerOptions(config.build)?.input === undefined)),
    onPrepare: () => {
      if (reactVersionChecked) return;
      reactVersionChecked = true;
      // Never install during a build: fail with the command to run instead.
      // The react/react-dom floor applies to both routers; RSDW is App Router only.
      const reactUpgrade = getReactUpgradeDeps(root, { includeRsdw: hasAppDir });
      if (reactUpgrade.length === 0) return;
      throw new Error(
        reactUpgradeRequiredMessage(
          detectPackageManager(root).replace(/ -D$/, ""),
          reactUpgrade,
          hasAppDir,
        ),
      );
    },
    shouldBuildPlainPages: () => !hasAppDir && !hasCloudflarePlugin && !hasNitroPlugin,
    // Nitro bundles the built RSC and SSR environments into its own server
    // output, so prerender before that bundle is built and ship the output.
    prerenderBeforeEnvironment: () => (hasNitroPlugin ? "nitro" : undefined),
    onHostPrerendered: (manifestDir) => {
      nitroPrerenderManifestDir = manifestDir;
    },
    createContext: () => ({
      cacheConfig: options.cache ?? null,
      configNodeEnv: viteCliBuildConfigNodeEnv,
      createPagesOnlyPlugins: (pagesClientAssetsModule) =>
        vinext({
          ...options,
          disableAppRouter: true,
          precompress: false,
          prerender: undefined,
          __skipBuildLifecycle: true,
          __pagesClientAssetsModule: pagesClientAssetsModule,
          __buildOutDir: buildOutDir,
        } as InternalVinextOptions),
      emptyOutDir: buildEmptyOutDir,
      hasAppDir,
      hasPagesDir,
      nextConfig,
      prerenderConfig,
      prerenderConcurrency: prerenderConfig?.concurrency,
      prerenderSecret,
      previewBuildCredentials,
      protectedDirs: { app: appDir, pages: pagesDir },
      revalidateSecret: revalidateSecret!,
      root,
      routeRootConfig: {
        appDir: options.appDir,
        disableAppRouter: options.disableAppRouter,
        outDir: buildOutDir,
        rscOutDir: options.rscOutDir,
        ssrOutDir: options.ssrOutDir,
      },
      rscBuildIdentity,
      rscCompatibilityId,
      skipHybridPagesBundle: hasCloudflarePlugin,
      // Next.js names root server entries after their file
      // (outputFileTracing* route keys, standalone output).
      traceRootEntries: [
        ...(instrumentationPath ? ["instrumentation"] : []),
        ...(middlewarePath ? [isProxyFile(middlewarePath) ? "proxy" : "middleware"] : []),
      ],
    }),
  });

  const plugins: PluginOption[] = [
    buildLifecyclePlugins[0],
    {
      // Realpaths can change between builds and while a dev server watches
      // (a symlink retargeted, a file created behind a symlinked folder).
      name: "vinext:canonical-paths-cache",
      buildStart() {
        canonicalPaths.clear();
      },
      watchChange() {
        canonicalPaths.clear();
      },
    },
    // Like Next's SWC lint_codemod_comments transform (webpack and Turbopack),
    // an unresolved `@next-codemod-error` comment in app code (including
    // `transpilePackages`) fails the build and shows as an error in dev.
    // Listed first among vinext's transforms, with a hook-level `order:
    // "pre"` (which Vite runs before other pre transforms), so it reads the
    // original source.
    {
      name: "vinext:lint-codemod-comments",
      enforce: "pre",
      transform: {
        order: "pre",
        filter: {
          id: { include: CODEMOD_COMMENT_MODULE_ID_RE, exclude: CODEMOD_COMMENT_EXCLUDED_ID_RE },
          code: CODEMOD_ERROR_COMMENT_RE,
        },
        handler(code, id) {
          if (isForeignNodeModule(id, nextConfig?.turbopackTranspilePackages ?? [])) return null;
          const error = findCodemodCommentError(code, id);
          if (error) this.error(error.message, error.start);
          return null;
        },
      },
    },
    {
      // The main config hook runs early (enforce: "pre") and derives the
      // default output directories from the `build.outDir` it sees then. A
      // later plugin may still set `build.outDir`, so move the defaults to
      // the final output root once every other config hook has run.
      name: "vinext:build-outdir",
      // `vite preview` resolves the config again and serves the
      // environments' outDirs, so they have to match the build's.
      apply: (_config, env) => env.command === "build" || env.isPreview === true,
      enforce: "post",
      config: {
        order: "post",
        handler(config, env) {
          if (internalOptions.__buildOutDir !== undefined) return;
          const environments: Record<string, { build: { outDir: string } }> = {};
          const finalOutDir = toSlash(config.build?.outDir ?? "dist");
          if (finalOutDir !== buildOutDir) {
            // Output directories set explicitly through vinext's options win.
            const explicitOutDirs: Record<string, string | undefined> = {
              client: options.clientOutDir,
              rsc: options.rscOutDir,
              ssr: hasAppDir ? options.ssrOutDir : undefined,
            };
            for (const [name, environment] of Object.entries(config.environments ?? {})) {
              const outDir = environment?.build?.outDir;
              if (outDir === undefined || explicitOutDirs[name] !== undefined) continue;
              const subdir = ["client", "server", "server/ssr"].find(
                (candidate) => toSlash(outDir) === path.join(buildOutDir, candidate),
              );
              if (subdir !== undefined) {
                environments[name] = { build: { outDir: path.join(finalOutDir, subdir) } };
              }
            }
            buildOutDir = finalOutDir;
          }
          if (env.command === "build") {
            const effectiveOutDir = (name: string) =>
              environments[name]?.build.outDir ?? config.environments?.[name]?.build?.outDir;
            // The client build runs last and empties its outDir, whether vinext,
            // @vitejs/plugin-rsc, a platform plugin or the user chose it.
            assertClientOutDirIsSeparate(root, {
              clientOutDir: effectiveOutDir("client"),
              rscOutDir: effectiveOutDir("rsc"),
              ssrOutDir: effectiveOutDir("ssr"),
              outDir: buildOutDir,
            });
          }
          return Object.keys(environments).length > 0 ? { environments } : undefined;
        },
      },
      configResolved(config) {
        if (config.command !== "build") return;
        // Vite empties each environment's output directories and the build
        // cleanup empties build.outDir, so none of them may hold the project
        // or its sources. Check the resolved values, after every config and
        // configEnvironment hook. With `build.outDir: "."` the derived
        // server/ and client/ would be the app's own directories. They're
        // checked with `build.write: false` too, since vinext's own hooks
        // still write to them.
        const safety = {
          root,
          protectedDirs: { app: appDir, pages: pagesDir, public: config.publicDir },
        };
        assertOutputDirIsSafe("build.outDir", buildOutDir, safety);
        for (const [name, environment] of Object.entries(config.environments)) {
          // vinext's own hooks write to build.outDir even when every bundler
          // output has its own dir.
          const outputDirs = new Set([
            path.resolve(root, environment.build.outDir),
            ...resolveEnvironmentOutputDirs(root, environment.build),
          ]);
          for (const outputDir of outputDirs) {
            assertOutputDirIsSafe(`${name} output directory`, outputDir, safety);
          }
        }
      },
    },
    {
      // Vite's dev server serves the files under the project root, so it
      // would serve a previous build's output, such as /dist/server/index.js.
      // Next's dev server serves nothing from a build: only /_next/static/*
      // comes from its distDir, which is .next/dev in dev. Deny the output
      // directories. Vite runs every configEnvironment hook after the config
      // hooks and before it resolves the server options, so the post-ordered
      // configEnvironment hook sees each environment's final output
      // directories (with build.outDir inherited) and adds them to the list
      // the config hook set. A later post-ordered config hook that sets its
      // own server.fs.deny replaces that list with a copy, so only the
      // directories known in the config hook reach it.
      name: "vinext:dev-deny-build-output",
      apply: (_config, env) => env.command === "serve" && env.isPreview !== true,
      enforce: "post",
      config: {
        order: "post",
        handler(config) {
          devFsDenyProtectedDirs = {
            app: appDir,
            pages: pagesDir,
            public: config.publicDir ?? "public",
          };
          const outputDirs = [
            config.build?.outDir ?? "dist",
            options.clientOutDir,
            options.rscOutDir,
            options.ssrOutDir,
            // Nitro writes its build to its preset's output directory,
            // `.output` by default, which its dev preset replaces.
            nitroOptions ? path.join(root, ".output") : undefined,
          ].filter((dir): dir is string => dir !== undefined);
          // The environments' outDirs known now. A later config hook that sets
          // its own server.fs.deny copies this list, so these stay in it.
          for (const environment of Object.values(config.environments ?? {})) {
            outputDirs.push(
              ...resolveEnvironmentOutputDirs(root, {
                outDir: environment?.build?.outDir ?? config.build?.outDir ?? "dist",
                rolldownOptions:
                  environment?.build?.rolldownOptions ?? config.build?.rolldownOptions,
              }),
            );
          }
          config.server ??= {};
          config.server.fs ??= {};
          devFsDeny = config.server.fs.deny = copyFsDeny(config.server.fs.deny);
          addDevFsDeny(outputDirs);
        },
      },
      configEnvironment: {
        order: "post",
        handler(_name, environment) {
          addDevFsDeny(
            resolveEnvironmentOutputDirs(root, {
              outDir: environment.build?.outDir ?? "dist",
              rolldownOptions: environment.build?.rolldownOptions,
            }),
          );
        },
      },
    },
    {
      // ── Dev request origin check ─────────────────────────────────────
      // Vite registers pre plugins' middlewares first, so listing this pre
      // plugin first validates every request (including /@*, /__vite*,
      // /node_modules* and source file paths) before Vite or any other vinext
      // middleware serves content, such as vinext:cloudflare-dev-module-urls,
      // which runs Vite's module middlewares itself.
      name: "vinext:dev-origin-check",
      apply: "serve",
      enforce: "pre",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const blockReason = validateDevRequest(
            {
              origin: req.headers.origin as string | undefined,
              host: req.headers.host,
              "x-forwarded-host": req.headers["x-forwarded-host"] as string | undefined,
              "sec-fetch-site": req.headers["sec-fetch-site"] as string | undefined,
              "sec-fetch-mode": req.headers["sec-fetch-mode"] as string | undefined,
            },
            nextConfig?.allowedDevOrigins,
          );
          if (blockReason) {
            console.warn(`[vinext] Blocked dev request: ${blockReason} (${req.url})`);
            res.writeHead(403, { "Content-Type": "text/plain" });
            res.end("Forbidden");
            return;
          }
          next();
        });
      },
    },
    {
      // Fetch forbids TRACE, TRACK and CONNECT, so the dev handlers would
      // throw building their Request. Carry them under a stand-in method that
      // route handler dispatch answers with 405. workerd receives TRACE itself.
      name: "vinext:dev-fetch-forbidden-method",
      apply: "serve",
      enforce: "pre",
      configureServer(server) {
        if (!hasAppDir || hasCloudflarePlugin) return;
        server.middlewares.use((req, _res, next) => {
          req.method = toFetchRequestMethod(req.method);
          next();
        });
      },
    },
    (() => {
      // ── Dev "use cache" deadlock probe (#1126) ────────────────────────
      // A dev fill idle for ten seconds is run again in a fresh module scope;
      // if it completes there, it fails with UseCacheDeadlockError. Needs the
      // RSC environment in this process: workerd (Cloudflare) and Nitro dev
      // keep it elsewhere, and there the fill timeout alone applies.
      let installedProbe: UseCacheProbe | undefined;
      const uninstall = () => {
        if (installedProbe && getUseCacheProbe() === installedProbe) setUseCacheProbe(undefined);
        installedProbe = undefined;
      };
      return {
        name: "vinext:dev-use-cache-probe",
        apply: "serve",
        configureServer(server) {
          if (!hasAppDir || hasCloudflarePlugin || hasNitroPlugin) return;
          const rscEnvironment = server.environments.rsc;
          if (!rscEnvironment || !isRunnableDevEnvironment(rscEnvironment)) return;
          installedProbe = createDevUseCacheProbe(
            rscEnvironment,
            resolveShimModulePath(_shimsDir, "internal/use-cache-probe-entry"),
          );
          setUseCacheProbe(installedProbe);
          server.httpServer?.once("close", uninstall);
        },
        buildEnd: uninstall,
      } satisfies Plugin;
    })(),
    createNitroDevDepsOptimizerGatePlugin(() => hasNitroPlugin),
    // Resolve tsconfig paths/baseUrl aliases so real-world Next.js repos
    // that use @/*, #/*, or baseUrl imports work out of the box.
    // Vite 8+ supports this natively via resolve.tsconfigPaths; from Vite 8.3
    // it reads the config vinext passes as Vite's `tsconfig`. This restarts
    // dev when that config changes in a way vinext or Vite only reads at
    // startup.
    createNextTsconfigWatchPlugin({
      current: () => nextTsconfig,
      load: () => loadNextTsconfigForRoot?.() ?? null,
      pathAliasesChanged: () => tsconfigPathAliasesChanged?.() ?? false,
      syncViteTsconfig: (next) => syncManagedViteTsconfig?.(next) ?? false,
    }),
    // `compiler.emotion` runs before styled-jsx: a module that uses both goes
    // through Next.js's SWC transform once, with both transforms.
    createEmotionPlugin(emotionPluginOptions),
    createStyledJsxPlugin(earlyBaseDir, { loader: nextSwcLoader }),
    // `experimental.swcPlugins` after emotion and styled-jsx, which compile
    // the modules they own first; SWC's automatic runtime honours the
    // `@jsxImportSource` pragma the emotion plugin leaves on the others.
    createSwcPluginsPlugin({
      loader: nextSwcLoader,
      getSwcPlugins: () => nextConfig?.swcPlugins ?? [],
      getTranspilePackages: () => nextConfig?.turbopackTranspilePackages ?? [],
      // Next.js's JSX runtime: `@emotion/react` outside the RSC layer when
      // `compiler.emotion` is on (build/swc/options.ts:156-160).
      getImportSource: (environmentName) =>
        nextConfig?.emotion && environmentName !== "rsc" ? "@emotion/react" : undefined,
      vinextPackageRoot: resolveVinextPackageRoot(),
    }),
    // Compile MDX to JSX before @vitejs/plugin-react handles the generated
    // component and injects Fast Refresh registration in dev.
    mdxProxyPlugin,
    // Post-ordered, so it sees MDX compiled to JavaScript by either vinext's
    // MDX plugin or the app's own.
    createEmotionMdxPlugin(emotionPluginOptions),
    // Next.js compiles project files with the project's Babel config when
    // one exists. This runs before vinext:jsx-in-js and vite:oxc, which can't
    // parse syntax such as Flow (cloudflare/vinext#1506).
    createBabelConfigPlugin(() => ({
      forceSwcTransforms: nextConfig?.forceSwcTransforms ?? false,
      includeExternalDirs:
        (nextConfig?.externalDir ?? false) || (nextConfig?.transpilePackages.length ?? 0) > 0,
      serverTarget: hasCloudflarePlugin ? "webworker" : "node",
      transpilePackages: [
        ...(nextConfig?.turbopackTranspilePackages ?? []),
        ...(nextConfig?.optimizePackageImports ?? []),
      ],
    })),
    // React Fast Refresh + JSX transform for client components.
    reactPluginPromise,
    // Next.js inlines `process.env.NEXT_RUNTIME` with webpack's DefinePlugin,
    // which skips dependencies in branches the constant makes unreachable, so
    // `if (process.env.NEXT_RUNTIME === "nodejs") ... else require("x")` never
    // resolves `x`. vite-plugin-commonjs hoists every require() to a top-level
    // import before Vite's define runs, so fold those comparisons first. The
    // values match the `process.env.NEXT_RUNTIME` defines set above and in
    // `vinext:compiler-define-server`. Turbopack inlines the `import.meta.env`
    // built-ins the same way (test/e2e/import-meta-env), so those fold here
    // too, with the values Vite's own define gives the environment.
    {
      name: "vinext:next-runtime-fold",
      enforce: "pre",
      transform: {
        filter: {
          id: { include: /\.[cm]?[jt]sx?(?:\?|$)/, exclude: /\/node_modules\// },
          code: /\bNEXT_RUNTIME\b|\bimport\s*\.\s*meta\s*\.\s*env\b/,
        },
        handler(code, id) {
          const isClient =
            this.environment.name === "client" || this.environment.config.consumer === "client";
          const { isProduction, mode } = this.environment.config;
          // An Edge route's own module copy folds with "edge" (cloudflare/vinext#2935).
          return replaceConsumerEnvironmentConditions(
            code,
            {
              nextRuntime: isClient ? "" : (runtimeFromId(id) ?? "nodejs"),
              importMetaEnv: { SSR: !isClient, DEV: !isProduction, PROD: isProduction, MODE: mode },
            },
            id,
          );
        },
      },
    },
    // Load an Edge App Router route's modules as their own module graph, with
    // `process.env.NEXT_RUNTIME` stamped "edge" — see
    // src/plugins/app-route-runtime.ts. Runs after the fold above, so
    // comparisons are folded before the remaining reads are stamped, and
    // before Vite's server define of "nodejs".
    createAppRouteRuntimePlugin({
      async onEdgeServerReference(importId, config) {
        edgeServerReferenceImportIds.add(importId);
        if (config.command !== "serve" || !rscPluginModulePromise) return;

        const { getPluginApi } = await rscPluginModulePromise;
        const pluginApi = getPluginApi(config);
        if (!pluginApi) return;
        registerAppRouteRuntimeDevServerReference(pluginApi.manager.serverReferences, importId);
      },
    }),
    // Next.js ignores requests without any statically known path component
    // during graph analysis and leaves a deterministic runtime failure.
    createIgnoreDynamicRequestsPlugin(() => nextConfig?.turbopackTranspilePackages ?? []),
    // Terminates the transform workers that `vinext:ignore-dynamic-requests`,
    // `vinext:typeof-window-scan` and `vinext:import-meta-url` may start, at
    // the end of each build and when a dev server closes.
    createTransformOffloadPlugin(),
    // `require("next/xyz")` reads the CommonJS view Next.js's entry exposes,
    // not vite-plugin-commonjs's `ns.default || ns` of the ESM shim.
    createNextCjsViewsPlugin(commonjsTransformFilter),
    // Preserve the `require` package-export condition before the CommonJS
    // transform below turns literal require() calls into static imports.
    createRequireConditionResolutionPlugin(createIdResolver, commonjsTransformFilter),
    // Transform CJS require()/module.exports to ESM before other plugins
    // analyze imports (RSC directive scanning, shim resolution, etc.)
    //
    // Skip project-local `.cjs`/`.cts` files during builds. `vinext init` renames CJS config
    // files to `.cjs` (e.g. `tailwind.config.js` → `tailwind.config.cjs`) when
    // it adds `"type": "module"`, and app code imports them extensionlessly
    // (`import cfg from "../tailwind.config"`). If `vite-plugin-commonjs`
    // rewrites their `module.exports` to ESM `export {}`, rolldown still infers
    // `moduleType: "cjs"` from the `.cjs`/`.cts` extension and re-parses the
    // rewritten output as CommonJS, failing with "Cannot use export statement
    // outside a module". Returning `false` during builds makes vite-plugin-commonjs
    // skip these project-local files so Rolldown's own CJS interop bundles them
    // instead. Dev has no later CJS lowering pass, so transform them here.
    // Conditional `require` targets use a synthetic `.js` identity so their
    // CJS source can be converted before plugin-rsc injects ESM proxy imports.
    // For dependencies that Node identifies as CommonJS, return true so the
    // files actually loaded through a bundled SSR graph are converted on
    // demand instead of requiring Vite's environment-wide dependency crawl.
    commonJsPlugin,
    // Keep a converted module's hashbang and directives ahead of the blocks
    // vite-plugin-commonjs prepends. Runs right after it.
    commonJsProloguePlugin,
    {
      name: "vinext:global-not-found-css-isolation",
      apply: "build",
      enforce: "pre",
      transform: {
        filter: {
          id: /(?:^|[/\\])global-not-found(?:\.[^./?\\]+)+(?:\?.*)?$/,
          code: /\.(?:css|scss|sass)['"]/,
        },
        handler(code: string, id: string) {
          const cleanId = toSlash(stripViteModuleQuery(id));
          if (
            !globalNotFoundCssIsolationPath ||
            canonicalize(cleanId) !== canonicalize(globalNotFoundCssIsolationPath)
          ) {
            return null;
          }
          return isolateGlobalNotFoundStylesheetImports(code, cleanId);
        },
      },
    },
    // Enable JSX in plain .js files. Next.js allows JSX in .js files
    // (Babel/SWC handle it transparently), but Vite 8's built-in `vite:oxc`
    // plugin excludes .js files by default (`exclude: /\.js$/`) AND infers
    // `lang: "js"` from the extension (which disables JSX parsing).
    //
    // We can't fix both issues via config alone:
    //  - Setting `oxc.exclude: []` bypasses the filter, but `lang` is still
    //    inferred as "js" from the extension, causing parse errors.
    //  - Setting `oxc.lang: "jsx"` globally breaks TypeScript files (OXC
    //    can't parse TS type annotations with `lang: "jsx"`).
    //
    // Additionally, `@vitejs/plugin-react` sets `jsxRefreshInclude` which
    // matches `.js` files, pulling them into `vite:oxc`'s transform even
    // when the main filter excludes them.
    //
    // Solution: use `enforce: "pre"` so this plugin's transform runs before
    // `vite:oxc`. We transform `.js` files with `lang: "jsx"` using Vite's
    // exported `transformWithOxc`. When `vite:oxc` later processes the
    // output, the JSX has already been compiled to createElement calls.
    //
    // For files inside `node_modules`, we only re-transform `.js`/`.mjs`
    // modules that begin with a React `"use client"` or `"use server"`
    // directive. Third-party Next.js client libraries routinely ship plain
    // `.js` files containing `"use client"` + JSX (Next.js's SWC pipeline
    // compiles JSX in `.js` transparently). Without this, `@vitejs/plugin-rsc`'s
    // `rsc:use-client` analysis pass parses those files via rolldown/oxc with
    // `lang: "js"` and fails with `RolldownError: Unexpected JSX expression`.
    //
    // We limit the node_modules transform to directive-bearing files to:
    //   1. avoid re-parsing every `.js` in `node_modules` (build perf), and
    //   2. avoid forcibly applying `lang: "jsx"` to library code that may use
    //      syntax incompatible with the JSX-enabled OXC parser.
    {
      name: "vinext:jsx-in-js",
      enforce: "pre" as const,
      transform: {
        filter: { id: /\.m?js(?:\?.*)?$/ },
        async handler(code: string, id: string) {
          const cleanId = toSlash(stripViteModuleQuery(id));

          // vinext's published runtime is already compiled by tsdown. Workspace
          // symlinks resolve these files outside node_modules, so skip them
          // explicitly instead of parsing the whole runtime again as possible
          // JSX on every cold request.
          if (isPathInside(__dirname, cleanId)) return;

          // Inside node_modules, restrict the JSX transform to files that carry
          // a React directive. `@vitejs/plugin-rsc` only parses such modules
          // (and only those failures have been observed in the wild). The cheap
          // `includes` check avoids any work for the vast majority of `.js`
          // files in `node_modules`.
          if (cleanId.includes("/node_modules/")) {
            if (!code.includes("use client") && !code.includes("use server")) {
              return;
            }
            if (!hasReactDirective(code)) {
              return;
            }
          }

          return cachedJsxInJsTransform(id, code, undefined, async () => {
            const result = await transformWithOxc(code, id, {
              lang: "jsx",
              jsx: { runtime: "automatic" as const },
              sourcemap: true,
            });
            return {
              code: result.code,
              map: result.map,
            };
          });
        },
      },
    } satisfies Plugin,
    // Runs after `vinext:jsx-in-js` so JSX in plain `.js` files has already
    // been compiled: `vite:react-compiler` infers the source language from the
    // file extension and cannot parse JSX inside a `.js` file.
    reactCompilerPluginPromise,
    // Allow `import 'server-only'` from middleware (and any module reachable
    // from it) in non-RSC environments. Registered before `vinext:config` so
    // its `enforce: "pre"` resolveId runs ahead of @vitejs/plugin-rsc's
    // `rsc:validate-imports` (which rejects bare `server-only` outside RSC).
    // See packages/vinext/src/plugins/middleware-server-only.ts for the
    // import-chain taint design.
    createMiddlewareServerOnlyPlugin({
      getMiddlewarePath: () => middlewarePath,
      getCanonicalMiddlewarePath: () =>
        middlewarePath ? (tryRealpathSync(middlewarePath) ?? middlewarePath) : null,
      isNeutralServerModule: (id) => {
        const canonicalId = canonicalizePageTransformPath(id);
        return isWithinPagesDirectory(canonicalId) && isApiPage(canonicalId);
      },
      serverOnlyShimPath: resolveShimModulePath(shimsDir, "server-only"),
    }),
    // Next.js validates a segment's Cache Components config while reading the
    // segment (`getAppPageStaticInfo`).
    createAppSegmentConfigValidationPlugin({
      getAppDirs: () =>
        hasAppDir
          ? [...new Set([toSlash(appDir), toSlash(tryRealpathSync(appDir) ?? appDir)])]
          : null,
      getCacheComponents: () => nextConfig?.cacheComponents === true,
      isSegmentFile: (filePath) =>
        (fileMatcher.isAppRouterPage(filePath) && !fileMatcher.isAppRouterRoute(filePath)) ||
        fileMatcher.isAppLayoutFile(filePath) ||
        fileMatcher.isAppDefaultFile(filePath),
      stripExtension: (filePath) => fileMatcher.stripExtension(filePath),
    }),
    createIncompatibleSegmentConfigPlugin({
      getAppDirs: () =>
        hasAppDir
          ? [...new Set([toSlash(appDir), toSlash(tryRealpathSync(appDir) ?? appDir)])]
          : null,
      getCacheComponents: () => nextConfig?.cacheComponents === true,
      getUseCache: () => nextConfig?.useCache === true,
      getRoot: () => root,
      isCheckedFile: (filePath) =>
        createIncompatibleSegmentConfigFileMatcher(fileMatcher.extensions)(filePath),
    }),
    // Next.js fails a metadata image route without a default export
    // (vercel/next.js#102835).
    createMetadataImageDefaultExportPlugin({
      getRoot: () => root,
      isMetadataImageRouteFile: (filePath) => {
        if (!hasAppDir) return false;
        const metadataRoutes = scanMetadataFiles(appDir, fileMatcher.extensions);
        if (metadataImageRouteFiles?.routes !== metadataRoutes) {
          const files = new Set<string>();
          for (const route of metadataRoutes) {
            if (!route.isDynamic || getMetadataImageRouteKind(route) === null) continue;
            files.add(toSlash(route.filePath));
            files.add(toSlash(tryRealpathSync(route.filePath) ?? route.filePath));
          }
          metadataImageRouteFiles = { routes: metadataRoutes, files };
        }
        return metadataImageRouteFiles.files.has(filePath);
      },
    }),
    createPagesNodeExternalsPlugin({
      getRoot: () => root,
      getPagesDir: () => (hasPagesDir ? pagesDir : null),
      getAliases: () => nextConfig?.aliases ?? {},
      getTsconfigAliases: () => pagesTsconfigAliases,
      getTsconfigExactAliases: () => pagesTsconfigExactAliases,
      getBundledPackages: () => pagesBundledPackages,
      // Same targets as `serverExternalPackages`: external on `vinext start`,
      // and on Nitro when it traces externals into its output (a Node preset
      // without `noExternals: true`), where `canExternalize` keeps to the
      // packages `mergeNitroTraceDeps` named. Workers have no node_modules at
      // runtime, so the Cloudflare build bundles everything.
      // `bundlePagesRouterDependencies` bundles them like the App Router.
      isEnabled: () =>
        !hasCloudflarePlugin &&
        nextConfig?.bundlePagesRouterDependencies !== true &&
        (!hasNitroPlugin || nitroTracesExternals()),
      isCacheComponents: () => nextConfig?.cacheComponents === true,
      canExternalize: (packageName) =>
        !hasNitroPlugin ||
        (pagesNitroTracedPackages ??= nitroTracedExternals(
          pagesNitroExternalCandidates,
          nitroTraceOptions,
        ).packages).has(packageName),
    }),
    // Resolve `data:text/css[+module],...` imports into virtual CSS files so
    // Vite's CSS pipeline (LightningCSS, CSS modules) processes them instead
    // of leaving the data URL as a runtime import that Node/workerd cannot
    // load. Matches Turbopack's behaviour for the Next.js
    // `css-modules-data-urls` fixture. See plugins/css-data-url.ts.
    dataUrlCssPlugin(),
    createCssModuleImportCompatibilityPlugin(),
    // CSS Modules keep their stylesheet when imported only for a side
    // effect, as in Next.js. See plugins/css-module-imports.ts.
    createCssModuleSideEffectsPlugin(),
    // Pins `build.cssTarget` where the app leaves it unset. See plugins/css-target.ts.
    createCssTargetPlugin(),
    createDevServerLifecyclePlugin(
      {},
      (config) => (config as InternalUserConfig)[VINEXT_DEV_CLI_LIFECYCLE] === true,
    ),
    {
      name: "vinext:config",
      enforce: "pre",
      // Expose normalized prerender config to build/deploy metadata loaders that
      // inspect the Vite plugin array after a fresh config load.
      ...({ [VINEXT_PRERENDER_CONFIG_PLUGIN_PROPERTY]: prerenderConfig } as Record<
        string,
        unknown
      >),
      ...({ [VINEXT_NEXT_CONFIG_PLUGIN_PROPERTY]: options.nextConfig ?? null } as Record<
        string,
        unknown
      >),
      ...({
        [VINEXT_ROUTE_ROOT_CONFIG_PLUGIN_PROPERTY]: {
          appDir: options.appDir,
          clientOutDir: options.clientOutDir,
          disableAppRouter: options.disableAppRouter,
          rscOutDir: options.rscOutDir,
          ssrOutDir: options.ssrOutDir,
        },
      } as Record<string, unknown>),
      ...({ [VINEXT_CACHE_CONFIG_PLUGIN_PROPERTY]: options.cache ?? null } as Record<
        string,
        unknown
      >),

      async config(config, env) {
        // Vite still accepts the legacy array form and wraps it the same way.
        const workerPlugins: unknown = config.worker?.plugins;
        appWorkerPlugins =
          typeof workerPlugins === "function"
            ? (workerPlugins as () => PluginOption[])
            : Array.isArray(workerPlugins)
              ? () => workerPlugins as PluginOption[]
              : undefined;
        hasPlainPagesBuildEnvironments = false;
        originalPlainPagesEnvironments = undefined;
        appChosenServerChunking = new Set(
          ["rsc", "ssr"].filter(
            (name) =>
              buildSetsChunking(config.build) ||
              buildSetsChunking(config.environments?.[name]?.build),
          ),
        );
        buildEmptyOutDir =
          typeof config.build?.emptyOutDir === "boolean" ? config.build.emptyOutDir : undefined;
        isServeCommand = env.command === "serve";
        // ipaddr.js (next/image private-IP guard) is a UMD CommonJS module that
        // crashes the dev module runner when transformed as ESM, so dev loads
        // it natively. Production builds must bundle it: it is vinext's own
        // dependency, so a bare `import "ipaddr.js"` left in dist/server cannot
        // be resolved from the app under strict layouts such as pnpm's.
        const ipaddrSsrExternal = env.command === "serve" ? ["ipaddr.js"] : [];
        root = resolveProjectDir(
          path.resolve(toSlash(process.cwd()), config.root ?? "."),
          config.resolve?.preserveSymlinks,
        );
        if (internalOptions.__buildOutDir === undefined) {
          hasUserBuildOutDir = config.build?.outDir !== undefined;
          buildOutDir = toSlash(config.build?.outDir ?? "dist");
        }
        const devCliLifecycleEnabled =
          env.command === "serve" &&
          env.isPreview !== true &&
          claimViteCliDevInvocation(
            root,
            (config as InternalUserConfig)[VINEXT_DEV_RESTART_CONFIG] === true,
            reservedDevCliInvocation &&
              (config as InternalUserConfig & { configFile?: string | false }).configFile === false,
          );
        buildLifecycleInvocation = (config as InternalUserConfig)[VINEXT_BUILD_LIFECYCLE_CONFIG];
        buildLifecycleEnabled =
          env.command === "build" &&
          !internalOptions.__skipBuildLifecycle &&
          (buildLifecycleInvocation !== undefined || claimViteCliBuildInvocation());
        const userResolve = config.resolve as UserResolveConfigWithTsconfigPaths | undefined;
        let tsconfigPathAliases: Record<string, string> = {};
        let tsconfigExactPathAliases: Record<string, string> = {};
        let tsconfigPathFallbacks: Record<string, TsconfigPathFallback[]> = {};
        let tsconfigExactPathFallbacks: Record<string, TsconfigPathFallback[]> = {};
        let tsconfigPassThrough: string[] = [];
        let tsconfigExactPassThrough: string[] = [];
        let sassTsconfigPathAliases: SassTsconfigPathAlias[] = [];
        const swcHelpersAlias = resolveSwcHelpersAlias(root);

        // Load .env files into process.env before anything else.
        // Next.js loads .env files before evaluating next.config.js, so
        // env vars are available in config, server-side code, and as
        // NEXT_PUBLIC_* defines for the client bundle.
        const mode = env?.mode ?? "development";
        // Like Vite, resolve a relative envDir from the project root.
        const envDir =
          config.envDir === false
            ? undefined
            : config.envDir
              ? path.resolve(root, config.envDir)
              : root;
        // Compare both resolved, so another spelling of the same directory
        // (e.g. through a symlink) keeps the early pass's values.
        if (
          earlyDotenv &&
          (envDir === undefined ||
            resolveProjectDir(envDir, config.resolve?.preserveSymlinks) !==
              resolveProjectDir(earlyDotenv.dir, config.resolve?.preserveSymlinks))
        ) {
          // Values the early pass read from another directory must not shadow
          // this envDir's. Variables set before vinext loaded stay. Unloading
          // also forgets them, so a later runtime assignment isn't taken for one.
          unloadDotenv();
          earlyDotenv = undefined;
        }
        if (configHookLoadedDotenv && env.command === "serve" && !env.isPreview) {
          // Vite restarts the dev server when a .env file or the envDir
          // changes, running this hook again. Like @next/env on a reload, drop
          // everything loaded from dotenv files so far (including the early
          // pass's and the CLI's), or it would shadow the new values as if set
          // before vinext loaded. Dotenv is process-global: other dev servers
          // in this process share what this one loads.
          unloadDotenv();
        }
        configHookLoadedDotenv = true;
        if (envDir) loadDotenv({ root: envDir, mode });
        // Build output always receives production defines. Preserve the
        // explicit NODE_ENV=test config-time behavior supported by the previous
        // vinext CLI, independently of Vite's mode.
        let resolvedNodeEnv: string;
        if (env?.command === "build" || env?.isPreview === true) {
          resolvedNodeEnv = "production";
        } else if (mode === "test") {
          resolvedNodeEnv = "test";
        } else {
          resolvedNodeEnv = "development";
        }
        const preserveTestNodeEnv =
          process.env.NODE_ENV === "test" && viteCliBuildConfigNodeEnv === "test";
        if (!preserveTestNodeEnv && process.env.NODE_ENV !== resolvedNodeEnv) {
          // Next.js's vendored global declarations mark NODE_ENV readonly even
          // though Node permits updating process.env at runtime.
          Reflect.set(process.env, "NODE_ENV", resolvedNodeEnv);
        }
        if (env?.command === "build") {
          previewBuildCredentials = getPreviewBuildCredentials() ?? createPreviewBuildCredentials();
          if (buildLifecycleEnabled) {
            revalidateSecret ??= randomBytes(32).toString("hex");
          }
        }
        draftModeSecret = previewBuildCredentials?.id ?? getPagesPreviewModeId();

        // Resolve the base directory for app/pages detection.
        // If appDir is provided, resolve it (supports both relative and absolute paths).
        // If not provided, auto-detect: check root first, then src/ subdirectory.
        let baseDir: string;
        if (options.appDir) {
          const dir = path.isAbsolute(options.appDir)
            ? options.appDir
            : path.resolve(root, options.appDir);
          baseDir = resolveProjectDir(dir, config.resolve?.preserveSymlinks);
        } else {
          // Auto-detect: prefer root-level app/ and pages/, fall back to src/
          const hasRootApp = fs.existsSync(path.join(root, "app"));
          const hasRootPages = fs.existsSync(path.join(root, "pages"));
          const hasSrcApp = fs.existsSync(path.join(root, "src", "app"));
          const hasSrcPages = fs.existsSync(path.join(root, "src", "pages"));

          if (hasRootApp || hasRootPages) {
            baseDir = root;
          } else if (hasSrcApp || hasSrcPages) {
            baseDir = path.join(root, "src");
          } else {
            baseDir = root;
          }
        }

        pagesDir = path.join(baseDir, "pages");
        canonicalPagesDir = canonicalize(pagesDir);
        appDir = path.join(baseDir, "app");
        canonicalAppDir = canonicalize(appDir);
        hasPagesDir = fs.existsSync(pagesDir);
        hasAppDir = !options.disableAppRouter && fs.existsSync(appDir);

        // Route scans are cached at module scope so the generated entries and
        // request handlers can share them. A Vite restart can create a new
        // server in the same Node process, however, so those caches may belong
        // to the previous server and no watcher exists to invalidate files
        // added while it was stopped. Start every config lifecycle from a
        // fresh filesystem snapshot; watcher events keep it fresh afterward.
        invalidateRouteCache(pagesDir);
        invalidateAppRouteCache();

        // Load next.config.js if present (always from project root, not src/),
        // unless vinext({ nextConfig }) explicitly overrides it.
        // Guard: resolve nextConfig only once per plugin instance. In Vite's
        // multi-environment build the config hook fires once per environment;
        // without this guard, resolveNextConfig() → resolveBuildId() generates
        // a fresh random UUID each time, causing different buildId values to be
        // baked into the RSC, SSR, and client bundles.
        // Note: fileMatcher, instrumentationPath, etc. are intentionally set
        // outside this guard — they are cheap and deterministic, and keeping
        // them here ensures they reflect the final resolved root on every call.
        if (!nextConfig) {
          const phase =
            env?.command === "build" ? PHASE_PRODUCTION_BUILD : PHASE_DEVELOPMENT_SERVER;
          let rawConfig: NextConfig | null;
          if (options.nextConfig) {
            const diskConfigPath = findNextConfigPath(root);
            if (diskConfigPath && !warnedInlineNextConfigOverride) {
              warnedInlineNextConfigOverride = true;
              console.warn(
                `[vinext] vinext({ nextConfig }) overrides ${path.basename(diskConfigPath)}. Remove one of the config sources to avoid drift.`,
              );
            }
            rawConfig = await resolveNextConfigInput(options.nextConfig, phase);
          } else {
            rawConfig = await loadNextConfig(root, phase);
          }
          nextConfig = await resolveNextConfig(rawConfig, root, {
            dev: env?.command === "serve" && env?.isPreview !== true,
            configSource: options.nextConfig ? "vinext({ nextConfig })" : undefined,
          });
          // The dev server matches redirects, rewrites and headers in this
          // process. Compile their sources now, like the generated entries
          // do at build time, so the first request does not pay for it (#389).
          if (env?.command === "serve" && env?.isPreview !== true) {
            for (const source of collectConfigSources(nextConfig)) compileConfigSource(source);
          }

          // Build-ID coordination across plugin instances.
          //
          // A single `vite build` can instantiate vinext() more than once —
          // the App Router multi-environment build (createBuilder().buildApp())
          // and the separate Pages Router SSR build for hybrid app+pages apps
          // are distinct plugin instances, each resolving its own config. Each
          // instance runs resolveBuildId() independently, so any non-deterministic
          // build ID diverges per instance: no `generateBuildId` (random UUID), a
          // `generateBuildId` that returns `null` (also a random UUID — see
          // resolveBuildId()), or any side-effecting `generateBuildId`. The result
          // is that the App Router runtime, the Pages Router runtime, the prerender
          // manifest, and dist/server/BUILD_ID could each get a different ID.
          //
          // The top-level build lifecycle resolves the build ID exactly once via
          // the same resolveBuildId() (including the null→UUID fallback) and
          // publishes that authoritative value for nested plugin instances.
          const sharedBuildId = process.env.__VINEXT_SHARED_BUILD_ID;
          if (sharedBuildId && sharedBuildId.length > 0) {
            nextConfig = { ...nextConfig, buildId: sharedBuildId };
          }
          if (env?.isPreview !== true && !internalOptions.__skipBuildLifecycle) {
            // Like next build and next dev (not next start, so `vite preview`
            // skips it). The nested hybrid Pages build skips it too, since the
            // main build already printed it.
            const pageFileMatcher = createValidFileMatcher(nextConfig.pageExtensions);
            typeScriptVersionCheck = {
              root,
              tsconfigPath: nextConfig.typescript.tsconfigPath,
              intentDirs: [hasPagesDir ? pagesDir : null, hasAppDir ? appDir : null].filter(
                (dir): dir is string => dir !== null,
              ),
              isPageFile: (filePath) => pageFileMatcher.isPageFile(filePath),
            };
            const typeScriptWarning = getTypeScriptVersionWarning(typeScriptVersionCheck);
            if (typeScriptWarning) {
              console.warn(`[vinext] ${typeScriptWarning}`);
              typeScriptVersionCheck = null;
            }
          }
        }
        if (rscPluginPromise) {
          // Like Next.js, closure arguments of Server Actions and "use cache"
          // functions are encrypted with this key, and a runtime
          // NEXT_SERVER_ACTIONS_ENCRYPTION_KEY overrides it
          // (getActionEncryptionKey in server/app-render/encryption-utils.ts).
          // A stable key keeps them decryptable across identical rebuilds.
          // Chosen after next.config is evaluated, as Next does, since the
          // config may set the variable.
          serverActionsEncryptionKey = loadOrGenerateServerActionsEncryptionKey({
            root,
            isBuild: env.command === "build",
          });
          rscPluginOptions.defineEncryptionKey = `process.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY || ${JSON.stringify(serverActionsEncryptionKey)}`;
        }
        // Preserve an explicit test environment while Vite and Next config are
        // evaluated, then keep the actual CLI build on production semantics.
        if (env?.command === "build" && earlyViteCliInvocation?.command === "build") {
          Reflect.set(process.env, "NODE_ENV", "production");
        }
        const configuredTsconfigPath = isRecord(nextConfig.typescript)
          ? typeof nextConfig.typescript.tsconfigPath === "string"
            ? nextConfig.typescript.tsconfigPath
            : undefined
          : undefined;
        // Next.js reads compiler options from one config: typescript.tsconfigPath
        // (else tsconfig.json) when it exists, else jsconfig.json
        // (build/load-jsconfig.ts). `paths` come from that config too.
        loadNextTsconfigForRoot = () => loadNextTsconfig(root, configuredTsconfigPath);
        nextTsconfig = loadNextTsconfigForRoot();
        const aliasesFor = (selected: NextTsconfig, fresh?: boolean) =>
          resolveTsconfigAliases(root, selected.configPath ?? configuredTsconfigPath, fresh);
        const resolvedTsconfigAliases = aliasesFor(nextTsconfig);
        tsconfigPathAliases = resolvedTsconfigAliases.vite;
        tsconfigExactPathAliases = resolvedTsconfigAliases.viteExact;
        tsconfigPathFallbacks = resolvedTsconfigAliases.viteFallbacks;
        tsconfigExactPathFallbacks = resolvedTsconfigAliases.viteExactFallbacks;
        tsconfigPassThrough = resolvedTsconfigAliases.vitePassThrough;
        tsconfigExactPassThrough = resolvedTsconfigAliases.viteExactPassThrough;
        pagesTsconfigAliases = tsconfigPathAliases;
        pagesTsconfigExactAliases = tsconfigExactPathAliases;
        sassTsconfigPathAliases = resolvedTsconfigAliases.sass;
        // Next.js resolves and compiles every file with the selected config,
        // while Vite's own discovery picks the nearest tsconfig per file (and
        // only tsconfig.json). So the selected config is always passed as
        // Vite's top-level `tsconfig`, which its native resolve.tsconfigPaths
        // (paths and baseUrl) and transforms read, through a generated wrapper
        // when Next.js's class-field default must be set (see
        // syncViteTsconfig). An explicit user `tsconfig` or
        // resolve.tsconfigPaths value remains untouched. Vite before 8.3 has
        // no `tsconfig` option, so there only the materialized `paths`
        // aliases apply.
        const managesViteTsconfig = canPassTsconfigToVite && config.tsconfig === undefined;
        const viteTsconfig = managesViteTsconfig ? syncViteTsconfig(root, nextTsconfig) : null;
        const nextTsconfigForVite = viteTsconfig?.path ?? undefined;
        // The dev watcher rewrites the wrapper on every change in the chain
        // and compares with the latest state, so every transition is seen.
        let viteTsconfigRestartKey = viteTsconfig?.restartKey;
        syncManagedViteTsconfig = managesViteTsconfig
          ? (next) => {
              if (!next) return false;
              const synced = syncViteTsconfig(root, next);
              const changed = synced.restartKey !== viteTsconfigRestartKey;
              viteTsconfigRestartKey = synced.restartKey;
              return changed;
            }
          : null;
        // With a configured tsconfigPath and no file to read, Next.js reads no
        // config, while Vite would discover tsconfig.json. Before Vite 8.3,
        // native discovery would read tsconfig.json in place of any
        // configured path.
        const shouldAutoEnableNativeTsconfigPaths =
          userResolve?.tsconfigPaths === undefined &&
          (configuredTsconfigPath === undefined ||
            (canPassTsconfigToVite && nextTsconfig.configPath !== null));
        // Refreshes the alias cache for the config selected now, so a dev
        // restart reads the edited paths, and compares with the latest state
        // so every transition is seen.
        let tsconfigAliasesSnapshot = JSON.stringify(resolvedTsconfigAliases);
        tsconfigPathAliasesChanged = () => {
          const next = JSON.stringify(
            aliasesFor(loadNextTsconfig(root, configuredTsconfigPath), true),
          );
          const changed = next !== tsconfigAliasesSnapshot;
          tsconfigAliasesSnapshot = next;
          return changed;
        };

        // tsconfig-derived alias entries carry a customResolver, which Vite 8
        // reports as deprecated during config resolution. Filter that warning
        // (see suppressAliasCustomResolverDeprecationWarning). Mutating
        // config.customLogger (rather than returning it) keeps mergeConfig
        // from deep-cloning the logger and flattening its hasWarned getter.
        if (
          Object.keys(tsconfigPathAliases).length > 0 ||
          Object.keys(tsconfigExactPathAliases).length > 0 ||
          tsconfigPassThrough.length > 0 ||
          tsconfigExactPassThrough.length > 0
        ) {
          config.customLogger = suppressAliasCustomResolverDeprecationWarning(
            config.customLogger ??
              createLogger(config.logLevel, { allowClearScreen: config.clearScreen }),
          );
        }
        // RSC-compat ID coordination across plugin instances — same rationale as
        // the build ID above. createRscCompatibilityId() falls back to a random
        // UUID per instance when no deploymentId is pinned, so a hybrid app+pages
        // build would otherwise bake two different compatibility tokens. The
        // top-level lifecycle publishes one value for every nested build.
        if (rscCompatibilityId === undefined) {
          const sharedRscCompatibilityId = process.env.__VINEXT_SHARED_RSC_COMPATIBILITY_ID;
          rscCompatibilityId =
            sharedRscCompatibilityId && sharedRscCompatibilityId.length > 0
              ? sharedRscCompatibilityId
              : createRscCompatibilityId(nextConfig);
        }
        if (env?.command === "build" && rscBuildIdentity === undefined) {
          const sharedRscBuildIdentity = process.env.__VINEXT_SHARED_RSC_BUILD_IDENTITY;
          rscBuildIdentity =
            sharedRscBuildIdentity && sharedRscBuildIdentity.length > 0
              ? sharedRscBuildIdentity
              : randomBytes(16).toString("hex");
        }
        fileMatcher = createValidFileMatcher(nextConfig.pageExtensions);
        // The route graph prunes strict-matching matchers (#3365). Its cache
        // was invalidated at the start of this config lifecycle above.
        setStrictRouteMatching(nextConfig.strictRouteMatching);
        // Next checks from next build and next dev, not next start, so
        // `vite preview` of a built app skips it.
        if (nextConfig.nextScriptWorkers && env?.isPreview !== true) {
          assertPartytownInstalled(root);
        }
        globalNotFoundCssIsolationPath =
          env?.command === "build" && nextConfig.globalNotFound
            ? findFileWithExts(appDir, "global-not-found", fileMatcher)
            : null;
        projectInstrumentationPath = findInstrumentationFile(root, fileMatcher);
        injectedInstrumentationModule = createInjectedInstrumentationModule(
          nextConfig.instrumentationInject.map((entry) =>
            entry.startsWith(".") || path.isAbsolute(entry) ? path.resolve(root, entry) : entry,
          ),
          projectInstrumentationPath,
        );
        instrumentationPath =
          injectedInstrumentationModule === null
            ? projectInstrumentationPath
            : VIRTUAL_INJECTED_INSTRUMENTATION;
        instrumentationClientPath = findInstrumentationClientFile(root, fileMatcher);
        const middlewareConventionDir =
          canonicalize(baseDir) === canonicalize(path.join(root, "src"))
            ? path.join(root, "src")
            : root;
        middlewarePath = findMiddlewareFile(root, fileMatcher, middlewareConventionDir);
        // With resolve.preserveSymlinks the module id stays the logical path,
        // so a realpath memoized before a restart can be stale.
        canonicalPaths.clear();
        pageTransformCanonicalPaths.clear();
        canonicalMiddlewarePath = middlewarePath ? canonicalize(middlewarePath) : null;
        if (middlewarePath) {
          const staticMatcher = extractMiddlewareMatcherConfigValue(middlewarePath);
          if (staticMatcher !== undefined) {
            validateMiddlewareMatcherPatterns(staticMatcher);
          }
        }
        const instrumentationClientInjects = nextConfig.instrumentationClientInject.map((spec) =>
          spec.startsWith("./") || spec.startsWith("../") ? path.resolve(root, spec) : spec,
        );
        clientInjectModule = instrumentationClientInjects.length
          ? generateInstrumentationClientInjectModule(
              instrumentationClientInjects,
              instrumentationClientPath,
              INSTRUMENTATION_CLIENT_EMPTY_MODULE,
            )
          : null;
        if (env?.command === "build") {
          await writeRouteTypes();
        }

        // Merge env from next.config.js with NEXT_PUBLIC_* env vars
        const defines = getNextPublicEnvDefines();
        const userNodeEnvDefine = config.define?.["process.env.NODE_ENV"];
        const hasUserNodeEnvDefine = Object.hasOwn(config.define ?? {}, "process.env.NODE_ENV");
        const nodeEnvDefine = hasUserNodeEnvDefine
          ? serializeViteDefine(userNodeEnvDefine)
          : JSON.stringify(resolvedNodeEnv);
        if (!hasUserNodeEnvDefine) {
          defines["process.env.NODE_ENV"] = nodeEnvDefine;
        }
        for (const [key, value] of Object.entries(nextConfig.env)) {
          // Skip NODE_ENV from next.config.js env — Next.js ignores it too,
          // and it would silently override the value we just set above.
          if (key === "NODE_ENV") continue;
          defines[`process.env.${key}`] = JSON.stringify(value);
        }
        // Expose basePath to client-side code
        defines["process.env.__NEXT_ROUTER_BASEPATH"] = JSON.stringify(nextConfig.basePath);
        // Let shared client shims compile out Pages-only behavior in pure App
        // Router builds while retaining it for Pages and hybrid applications.
        // An App Router build whose pages/ has no page-extension files (e.g.
        // only Markdown content) serves no Pages routes, so it counts as pure
        // App Router. Dev keeps the directory check because page files can be
        // added without a restart. Client rewrites also keep it: the hybrid
        // owner check sends external and server-evaluated rewrites to a
        // document load instead of an RSC fetch or prefetch.
        const hasClientRewrites =
          nextConfig.rewrites.beforeFiles.length > 0 ||
          nextConfig.rewrites.afterFiles.length > 0 ||
          nextConfig.rewrites.fallback.length > 0;
        const hasPagesRouter =
          hasPagesDir &&
          (env?.command !== "build" ||
            !hasAppDir ||
            hasClientRewrites ||
            (await hasPagesRouterFiles(pagesDir, fileMatcher)));
        defines["process.env.__VINEXT_HAS_PAGES_ROUTER"] = JSON.stringify(String(hasPagesRouter));
        defines["process.env.__VINEXT_HAS_CLIENT_REWRITES"] = JSON.stringify(
          String(hasClientRewrites),
        );
        defines["process.env.__VINEXT_HAS_CONFIG_HEADERS"] = JSON.stringify(
          String(nextConfig.headers.length > 0),
        );
        defines["process.env.__VINEXT_HAS_CONFIG_REDIRECTS"] = JSON.stringify(
          String(nextConfig.redirects.length > 0),
        );
        defines["process.env.__VINEXT_HAS_CONFIG_REWRITES"] = JSON.stringify(
          String(
            nextConfig.rewrites.beforeFiles.length > 0 ||
              nextConfig.rewrites.afterFiles.length > 0 ||
              nextConfig.rewrites.fallback.length > 0,
          ),
        );
        // Expose experimental.staleTimes to client-side code so full prefetches
        // and committed dynamic navigations use Next.js' distinct freshness
        // windows. Values are in seconds; matches Next.js' define-env plumbing.
        defines["process.env.__NEXT_CLIENT_ROUTER_DYNAMIC_STALETIME"] = JSON.stringify(
          String(nextConfig.staleTimes.dynamic),
        );
        defines["process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME"] = JSON.stringify(
          String(nextConfig.staleTimes.static),
        );
        defines["process.env.__VINEXT_PREFETCH_INLINING"] = JSON.stringify(
          nextConfig.prefetchInlining ? "true" : "false",
        );
        // Emit a raw boolean (not the "true"/"false" string form used by the
        // sibling defines above): the consumer guards with
        // `if (process.env.__NEXT_GESTURE_TRANSITION)`, so the literal `false`
        // tree-shakes the gesture method away when disabled, whereas the
        // string "false" would be truthy. Matches Next.js define-env.ts.
        defines["process.env.__NEXT_GESTURE_TRANSITION"] = JSON.stringify(
          nextConfig.gestureTransition,
        );
        defines["process.env.__NEXT_APP_NAV_FAIL_HANDLING"] = JSON.stringify(
          nextConfig.appNavFailHandling,
        );
        // Raw boolean like Next.js define-env.ts, so the event-building path in
        // instrumentation-client-state.ts drops out when the flag is off.
        defines["process.env.__NEXT_INSTRUMENTATION_CLIENT_ROUTER_TRANSITION_EVENTS"] =
          JSON.stringify(nextConfig.instrumentationClientRouterTransitionEvents);
        // Raw boolean, as Next.js's define-env.ts emits it: the opt-in
        // per-branch metadata resolution for parallel routes.
        defines["process.env.__NEXT_PARALLEL_ROUTE_METADATA"] = JSON.stringify(
          nextConfig.parallelRouteMetadata,
        );
        // `experimental.useOffline`, as Next.js's define-env.ts:263 emits it.
        // The App Router's OfflineProvider, offline listeners and the
        // navigation, action and prefetch retries are all gated on it; without
        // the define they never ran and a navigation that lost the network
        // fell back to a document load (test/e2e/app-dir/use-offline).
        defines["process.env.__NEXT_USE_OFFLINE"] = JSON.stringify(nextConfig.useOffline);
        // `experimental.optimisticRouting`, a raw boolean as Next.js's
        // define-env.ts emits it. It gates the segment cache's prediction of
        // a route entry from a known URL of the same route
        // (segment-cache/cache.ts:605, `matchKnownRoute`).
        defines["process.env.__NEXT_OPTIMISTIC_ROUTING"] = JSON.stringify(
          nextConfig.optimisticRouting,
        );
        defines["process.env.__NEXT_TEST_MODE"] = JSON.stringify(
          process.env.__NEXT_TEST_MODE ?? false,
        );
        // App Router StrictMode. Unlike the Pages Router (opt-in), Next.js turns
        // it on when `reactStrictMode` is unset and only an explicit `false`
        // opts out (packages/next/src/build/define-env.ts,
        // `__NEXT_STRICT_MODE_APP`). Raw boolean so the client wrap tree-shakes.
        defines["process.env.__NEXT_STRICT_MODE_APP"] = JSON.stringify(
          nextConfig.reactStrictMode ?? true,
        );
        // Expose experimental.scrollRestoration to the Pages Router client.
        // Next.js defines this from config.experimental.scrollRestoration in
        // packages/next/src/build/define-env.ts.
        defines["process.env.__NEXT_SCROLL_RESTORATION"] = JSON.stringify(
          nextConfig.scrollRestoration ? "true" : "false",
        );
        // Expose trailingSlash to client-side code so <Link> can render hrefs
        // in the canonical form and avoid an unnecessary 308 redirect bounce.
        defines["process.env.__VINEXT_TRAILING_SLASH"] = JSON.stringify(
          nextConfig.trailingSlash ? "true" : "false",
        );
        // next.config `generateEtags: false` gives no page an ETag, so none
        // answers a conditional request with a 304, as in Next.js.
        defines["process.env.__VINEXT_GENERATE_ETAGS"] = JSON.stringify(
          nextConfig.generateEtags ? "true" : "false",
        );
        // Next.js defines __NEXT_MANUAL_TRAILING_SLASH from
        // skipTrailingSlashRedirect so client hrefs keep the slash as written.
        defines["process.env.__VINEXT_MANUAL_TRAILING_SLASH"] = JSON.stringify(
          nextConfig.skipTrailingSlashRedirect ? "true" : "false",
        );
        // Pages client config-rule matching sees the locale root as the server
        // does (`shouldRestoreLocaleRootTrailingSlash`).
        defines["process.env.__VINEXT_SKIP_PROXY_URL_NORMALIZE"] = JSON.stringify(
          nextConfig.skipProxyUrlNormalize ? "true" : "false",
        );
        // Next.js uses this compile-time value to switch App Router navigation
        // from header-selected RSC responses to static `.txt` Flight assets.
        defines["process.env.__NEXT_CONFIG_OUTPUT"] = JSON.stringify(nextConfig.output ?? "");
        // Next.js defines `process.env.__NEXT_CACHE_LIFE` for every bundle;
        // the cacheLife() shim reads its profiles from this define.
        defines["process.env.__VINEXT_CACHE_LIFE_PROFILES"] = JSON.stringify(
          serializeCacheLifeProfiles(nextConfig.cacheLife),
        );
        // Seconds before a "use cache" fill is reported as stalled, and the
        // page generation ceiling a prerender clamps it to (Next.js's
        // `experimental.useCacheTimeout` and `staticPageGenerationTimeout`).
        defines["process.env.__VINEXT_USE_CACHE_TIMEOUT"] = JSON.stringify(
          String(nextConfig.useCacheTimeout),
        );
        defines["process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT"] = JSON.stringify(
          String(nextConfig.staticPageGenerationTimeout),
        );
        // Expose image remote patterns for validation in next/image shim
        defines["process.env.__VINEXT_IMAGE_REMOTE_PATTERNS"] = JSON.stringify(
          JSON.stringify(nextConfig.images?.remotePatterns ?? []),
        );
        defines["process.env.__VINEXT_IMAGE_DOMAINS"] = JSON.stringify(
          JSON.stringify(nextConfig.images?.domains ?? []),
        );
        // `images.path`, the URL prefix next/image emits (shims/image-props.ts).
        defines["process.env.__VINEXT_IMAGE_PATH"] = JSON.stringify(
          typeof nextConfig.images?.path === "string" ? nextConfig.images.path : "",
        );
        // Expose allowed image widths (union of deviceSizes + imageSizes) for
        // server-side validation. Matches Next.js behavior: only configured
        // sizes are accepted by the image optimization endpoint.
        {
          const deviceSizes = nextConfig.images?.deviceSizes ?? [
            640, 750, 828, 1080, 1200, 1920, 2048, 3840,
          ];
          const imageSizes = nextConfig.images?.imageSizes ?? DEFAULT_IMAGE_SIZES;
          defines["process.env.__VINEXT_IMAGE_DEVICE_SIZES"] = JSON.stringify(
            JSON.stringify(deviceSizes),
          );
          defines["process.env.__VINEXT_IMAGE_SIZES"] = JSON.stringify(JSON.stringify(imageSizes));
          // Emit the configured qualities allowlist, or `null` when unset. With a
          // list, the default loader rounds `quality` to the closest entry like
          // Next.js. When unset, vinext deliberately keeps the Next.js 14/15
          // behaviour (any quality 1-100, the prop used as written) rather than
          // Next.js 16's `[75]` default, so migrating apps don't break.
          defines["process.env.__VINEXT_IMAGE_QUALITIES"] = JSON.stringify(
            JSON.stringify(nextConfig.images?.qualities ?? null),
          );
        }
        // Expose dangerouslyAllowSVG flag for the image shim's auto-skip logic.
        // When false (default), .svg sources bypass the optimization endpoint.
        defines["process.env.__VINEXT_IMAGE_DANGEROUSLY_ALLOW_SVG"] = JSON.stringify(
          String(nextConfig.images?.dangerouslyAllowSVG ?? false),
        );
        // Expose dangerouslyAllowLocalIP flag for the image shim's private-IP guard.
        // When false (default), remote image URLs with literal private-IP hostnames are blocked.
        defines["process.env.__VINEXT_IMAGE_DANGEROUSLY_ALLOW_LOCAL_IP"] = JSON.stringify(
          String(nextConfig.images?.dangerouslyAllowLocalIP ?? false),
        );
        defines["process.env.__VINEXT_IMAGE_UNOPTIMIZED"] = JSON.stringify(
          String(nextConfig.images?.unoptimized === true),
        );
        // images.loader / images.loaderFile modes the next/image shim validates
        // against at render time (shims/image-props.ts, shims/image.tsx).
        defines["process.env.__VINEXT_IMAGE_CUSTOM_LOADER"] = JSON.stringify(
          String(nextConfig.images?.loader === "custom"),
        );
        defines["process.env.__VINEXT_IMAGE_LOADER_FILE"] = JSON.stringify(
          String(Boolean(nextConfig.images?.loaderFile)),
        );
        // `images.loader`, which picks next/legacy/image's built-in loader
        // (client/legacy/image.tsx `loaders`; shims/legacy-image.tsx).
        defines["process.env.__VINEXT_IMAGE_LOADER"] = JSON.stringify(
          nextConfig.images?.loader ?? "default",
        );
        // Next.js's default loader rejects a local source with a query string
        // unless images.localPatterns is set (shared/lib/image-loader.ts, and
        // the legacy loader in client/legacy/image.tsx). A loader file or the
        // "custom" loader replaces the default loader, and next/legacy/image
        // builds "imgix", "cloudinary" and "akamai" URLs with its own loaders,
        // so the check never runs for those configs.
        defines["process.env.__VINEXT_IMAGE_ALLOW_LOCAL_QUERY"] = JSON.stringify(
          String(
            nextConfig.images?.localPatterns !== undefined ||
              Boolean(nextConfig.images?.loaderFile) ||
              (nextConfig.images?.loader !== undefined && nextConfig.images.loader !== "default"),
          ),
        );
        // Build ID — resolved from next.config generateBuildId() or random UUID.
        // Server entries read it, and it namespaces ISR cache keys so a
        // previous deploy's entries are never served. The real value is a
        // server-only define (see vinext:compiler-define-server): a random
        // per-build value in the browser would rename client chunks on every
        // build.
        defines["process.env.__VINEXT_BUILD_ID"] = "undefined";
        // Public identity for App Router RSC compatibility checks. Prefer
        // Next.js-style deploymentId when configured; otherwise generate a
        // separate token so RSC headers do not expose generateBuildId()
        // verbatim. Like the build identity below, the real value is a
        // server-only define: the server writes it into the page bootstrap and
        // the browser reads it from there, so it never renames client chunks.
        defines["process.env.__VINEXT_RSC_COMPATIBILITY_ID"] = JSON.stringify("");
        // Per-build server identity. Only server responses carry it, so the
        // real value is a server-only define (see vinext:compiler-define-server).
        // Baking it into the browser would rename every client chunk that
        // reaches its module on each build, even when nothing changed.
        defines["process.env.__VINEXT_RSC_BUILD_IDENTITY"] = JSON.stringify("");
        // Deployment ID — mirrors Next.js' configured NEXT_DEPLOYMENT_ID.
        // This remains empty when deploymentId is not configured; the separate
        // "use cache" key builder falls back to __VINEXT_BUILD_ID when needed.
        defines["process.env.__VINEXT_DEPLOYMENT_ID"] = JSON.stringify(
          nextConfig.deploymentId ?? "",
        );
        // Public `process.env.NEXT_DEPLOYMENT_ID` — Next.js statically inlines
        // this into client (and web worker) bundles via its DefinePlugin so
        // that user code like `new Worker(new URL('./w.ts', import.meta.url))`
        // can read `process.env.NEXT_DEPLOYMENT_ID` from inside the worker.
        // Workers can't easily share a globalThis with the main thread, so
        // inlining at compile time is the only reliable channel.
        //
        // We keep parity by exposing the same identifier in vinext: when a
        // deploymentId is configured we inline the string, otherwise inline
        // `false` to mirror Next.js' behavior when the value is absent.
        // See: packages/next/src/build/define-env.ts (`isClient` branch).
        defines["process.env.NEXT_DEPLOYMENT_ID"] = nextConfig.deploymentId
          ? JSON.stringify(nextConfig.deploymentId)
          : "false";
        // `process.env.NEXT_RUNTIME` — compile-time constant that identifies
        // the target runtime for the current bundle.  Next.js sets this in
        // every environment via its webpack DefinePlugin
        // (see packages/next/src/build/define-env.ts).  Client bundles receive
        // `''` (empty string); server bundles receive `'nodejs'` or `'edge'`
        // depending on the route's configured runtime.
        //
        // Here we set the client-bundle default to `''` at the top-level Vite
        // define, matching Next.js's client value.  The server value
        // (`'nodejs'`) is overlaid per-environment in the
        // `vinext:compiler-define-server` configEnvironment hook below, which
        // Vite merges over this base value for server environments only.
        defines["process.env.NEXT_RUNTIME"] = '""';
        // Next.js version compat — mirrors Next.js' `process.env.__NEXT_VERSION`,
        // which is substituted by their webpack DefinePlugin at build time
        // (see `packages/next/src/client/next.ts` line 5 and
        // `packages/next/src/client/app-bootstrap.ts` line 11). Userland code
        // and third-party libraries occasionally branch on this value, and
        // it's the source for `window.next.version` (set in
        // `client/window-next.ts`). We report the vinext package version
        // because vinext is the runtime — there is no underlying Next.js
        // version to surface.
        defines["process.env.__NEXT_VERSION"] = JSON.stringify(getVinextVersion());
        // App Shells — plumbing-only flag. The value is read from
        // `experimental.appShells` in next.config. Actual App Shell prefetching
        // behavior requires the segment-cache architecture, which vinext does not
        // yet implement (see issue #1614). Setting this to `true` only makes the
        // build-time define available for client-side feature gating; it does not
        // enable functional App Shell prefetching.
        // See: https://github.com/vercel/next.js/pull/93997
        defines["process.env.__NEXT_APP_SHELLS"] = JSON.stringify(nextConfig.appShells);
        // Cache Components — Next.js exposes this as a boolean build-time
        // DefinePlugin value. Some upstream fixtures intentionally use
        // `!!process.env.__NEXT_CACHE_COMPONENTS`, so the disabled state must
        // compile to `false`, not the truthy string "false".
        // See: packages/next/src/build/define-env.ts
        defines["process.env.__NEXT_CACHE_COMPONENTS"] = JSON.stringify(
          nextConfig.cacheComponents ?? false,
        );
        // Gates router.experimental_prepare(), as Next.js's define-env entry.
        defines["process.env.__NEXT_PREPARE_NAVIGATION"] = JSON.stringify(
          nextConfig.prepareNavigation ?? false,
        );
        // Boolean like Next.js' define-env entry; gates whether the static stage
        // of a navigation response is cached for `staleTimes.static`.
        defines["process.env.__NEXT_EXPERIMENTAL_CACHED_NAVIGATIONS"] = JSON.stringify(
          nextConfig.cachedNavigations,
        );
        // next.config `partialPrefetching`, which the server reads to embed a
        // runtime prefetch in a staged navigation (server/app-page-dispatch.ts
        // usesPartialPrefetching), as Next.js's renderOpts.partialPrefetching.
        defines["process.env.__VINEXT_PARTIAL_PREFETCHING"] = JSON.stringify(
          nextConfig.cacheComponents === true && nextConfig.partialPrefetching === true,
        );

        // User-defined compile-time constants from `compiler.define` in
        // next.config. Applied to BOTH client and server bundles via Vite's
        // top-level `define`. Values are already JSON-stringified by
        // resolveNextConfig (matching Webpack DefinePlugin semantics).
        // Server-only `compiler.defineServer` entries are layered in below
        // via `configEnvironment` so they never leak into the client bundle.
        //
        // Parity with Next.js: collide against any internal define (e.g.
        // `process.env.NODE_ENV`, `process.env.__NEXT_*`, `__VINEXT_*`) and
        // throw, instead of silently overwriting. Mirrors the check in
        // packages/next/src/build/define-env.ts.
        // See: https://nextjs.org/docs/app/api-reference/config/next-config-js/compiler#define
        // Server-only internal defines that have no client placeholder above.
        const serverOnlyDefines = new Set([
          DRAFT_MODE_SECRET_REFERENCE,
          PRERENDER_SECRET_REFERENCE,
        ]);
        for (const [key, value] of Object.entries(nextConfig.compilerDefine)) {
          if (key in defines || serverOnlyDefines.has(key) || key === "process.browser") {
            throw new Error(
              `The \`compiler.define\` option is configured to replace the \`${key}\` variable. ` +
                `This variable is either part of a built-in or is already configured.`,
            );
          }
          defines[key] = value;
        }
        // `compiler.defineServer` is applied per-environment below, but we
        // still validate collisions here against (a) vinext's internal
        // defines and (b) the user's own `compiler.define` map — Next.js
        // rejects both cases. Doing the check eagerly keeps the failure
        // mode predictable: misconfigured projects fail at config resolution
        // instead of producing subtly wrong output.
        for (const key of Object.keys(nextConfig.compilerDefineServer)) {
          if (key in defines || serverOnlyDefines.has(key) || key === "process.browser") {
            throw new Error(
              `The \`compiler.defineServer\` option is configured to replace the \`${key}\` variable. ` +
                `This variable is either part of a built-in or is already configured.`,
            );
          }
        }

        // Build the shim alias map. Exact `.js` variants are included for the
        // public Next entrypoints that are file-backed in `next/package.json`.
        // Some libraries (for example `nuqs`) import `next/navigation.js`
        // directly; aliasing the `.js` form ensures it reaches vinext's shim
        // instead of real Next.
        nextShimMap = Object.fromEntries(
          Object.entries({
            ...Object.fromEntries(
              Object.entries(_publicNextShimMap)
                .filter(([, definition]) => !definition.reactServer)
                .map(([specifier, definition]) => [
                  specifier,
                  path.join(shimsDir, publicNextShimModule(definition.shim)),
                ]),
            ),
            // Internal next/dist/* paths used by popular libraries
            // (next-intl, @clerk/nextjs, @sentry/nextjs, next-nprogress-bar, etc.)
            "next/dist/shared/lib/app-router-context.shared-runtime": path.join(
              shimsDir,
              "internal",
              "app-router-context",
            ),
            "next/dist/shared/lib/app-router-context": path.join(
              shimsDir,
              "internal",
              "app-router-context",
            ),
            "next/dist/shared/lib/router-context.shared-runtime": path.join(
              shimsDir,
              "internal",
              "router-context",
            ),
            "next/dist/shared/lib/utils": path.join(shimsDir, "internal", "utils"),
            "next/dist/server/api-utils": path.join(shimsDir, "internal", "api-utils"),
            "next/dist/server/web/spec-extension/cookies": path.join(
              shimsDir,
              "internal",
              "cookies",
            ),
            "next/dist/compiled/@edge-runtime/cookies": path.join(shimsDir, "internal", "cookies"),
            "next/dist/server/app-render/work-unit-async-storage.external": path.join(
              shimsDir,
              "internal",
              "work-unit-async-storage",
            ),
            "next/dist/client/components/work-unit-async-storage.external": path.join(
              shimsDir,
              "internal",
              "work-unit-async-storage",
            ),
            "next/dist/client/components/request-async-storage.external": path.join(
              shimsDir,
              "internal",
              "work-unit-async-storage",
            ),
            "next/dist/client/components/request-async-storage": path.join(
              shimsDir,
              "internal",
              "work-unit-async-storage",
            ),
            "next/dist/server/request/root-params": path.join(shimsDir, "root-params"),
            // `cacheLife` and `cacheTag` by their module paths, which
            // `next/cache` re-exports (packages/next/cache.js, v16.4.6). Real
            // Next's copies read `__NEXT_USE_CACHE` and Next's own work-unit
            // store, so they throw or do nothing in a vinext render.
            "next/dist/server/use-cache/cache-life": path.join(shimsDir, "cache"),
            "next/dist/server/use-cache/cache-tag": path.join(shimsDir, "cache"),
            // Re-export public modules for internal path imports
            // "next/dist/client/components/navigation" in _reactServerShims (#834).
            "next/dist/server/config-shared": path.join(shimsDir, "internal", "utils"),
            // server-only / client-only marker packages
            "server-only": path.join(shimsDir, "server-only"),
            "client-only": path.join(shimsDir, "client-only"),
            "vinext/error-boundary": path.join(shimsDir, "error-boundary"),
            "vinext/layout-segment-context": path.join(shimsDir, "layout-segment-context"),
            "vinext/metadata": path.join(shimsDir, "metadata"),
            "vinext/fetch-cache": path.join(shimsDir, "fetch-cache"),
            "vinext/cache-runtime": path.join(shimsDir, "cache-runtime"),
            "vinext/navigation-state": path.join(shimsDir, "navigation-state"),
            "vinext/unified-request-context": path.join(shimsDir, "unified-request-context"),
            "vinext/pages-router-runtime": path.join(shimsDir, "pages-router-runtime"),
            "vinext/router-state": path.join(shimsDir, "router-state"),
            "vinext/head-state": path.join(shimsDir, "head-state"),
            "vinext/i18n-state": path.join(shimsDir, "i18n-state"),
            "vinext/i18n-context": path.join(shimsDir, "i18n-context"),
            "vinext/document-placeholders": path.join(shimsDir, "document-placeholders"),
            "vinext/client": path.resolve(__dirname, "client", "index"),
            "vinext/cache": path.resolve(__dirname, "cache"),
            "vinext/instrumentation": path.resolve(__dirname, "server", "instrumentation"),
            "vinext/instrumentation-client": path.resolve(
              __dirname,
              "client",
              "instrumentation-client",
            ),
            "vinext/dev-error-overlay": path.resolve(__dirname, "client", "dev-error-overlay"),
            "vinext/route-announcer": path.resolve(__dirname, "client", "route-announcer"),
            "vinext/html": path.resolve(__dirname, "server", "html"),
            ...(clientInjectModule === null
              ? {
                  "private-next-instrumentation-client":
                    instrumentationClientPath ?? INSTRUMENTATION_CLIENT_EMPTY_MODULE,
                }
              : {}),
          }).flatMap(([k, v]) =>
            k.startsWith("next/")
              ? [
                  [k, v],
                  [`${k}.js`, v],
                ]
              : [[k, v]],
          ),
        );

        // An installed vinext lives in node_modules, so the dep optimizer would
        // pre-bundle these specifiers (an app's `next/link`, or a library's
        // `next/navigation.js`) into a copy of the shim and its module state:
        // router state, prefetch caches and instrumentation hooks. Excluding
        // them keeps one instance, the one vinext's runtime imports. Excluded
        // imports inside pre-bundled libraries stay bare and reach the shim.
        shimOptimizeDepsExclude = mergeOptimizeDepsExclude(
          VINEXT_OPTIMIZE_DEPS_EXCLUDE,
          Object.keys(nextShimMap),
          [..._reactServerShims.keys()],
        );

        // Detect if Cloudflare's vite plugin is present — if so, skip
        // SSR externals (Workers bundle everything, can't have Node.js externals).
        const pluginsFlat: unknown[] = [];
        function flattenPlugins(arr: unknown[]) {
          for (const p of arr) {
            if (Array.isArray(p)) flattenPlugins(p);
            else if (p) pluginsFlat.push(p);
          }
        }
        flattenPlugins((config.plugins as unknown[]) ?? []);
        hasCloudflarePlugin = pluginsFlat.some(
          (p: unknown) =>
            p &&
            typeof p === "object" &&
            "name" in p &&
            typeof p.name === "string" &&
            (p.name === "vite-plugin-cloudflare" || p.name.startsWith("vite-plugin-cloudflare:")),
        );
        const configuredMultiStageOutput = options.cache?.cdn?.output;
        matchedMultiStageOutput =
          configuredMultiStageOutput?.type === "multi-stage" &&
          (configuredMultiStageOutput.matchesBuild?.({
            plugins: pluginsFlat as { name?: string }[],
          }) ??
            true)
            ? configuredMultiStageOutput
            : undefined;
        // Dev retains the ordinary single-stage request path, but the host
        // entry still needs adapter-owned named exports (for example Durable
        // Object classes declared in Wrangler configuration).
        selectedMultiStageOutput = isServeCommand ? undefined : matchedMultiStageOutput;
        hasNitroPlugin = pluginsFlat.some(
          (p: unknown) =>
            p &&
            typeof p === "object" &&
            "name" in p &&
            typeof p.name === "string" &&
            (p.name === "nitro" || p.name.startsWith("nitro:")),
        );
        // The Node.js server (with DNS pinning) and Workers
        // (worker-remote-image.ts) fetch remote image sources; Nitro keeps
        // rendering them as-is.
        defines["process.env.__VINEXT_IMAGE_REMOTE_OPTIMIZATION"] = JSON.stringify(
          String(!hasNitroPlugin),
        );

        // Resolve PostCSS string plugin names that Vite can't handle.
        // Next.js projects commonly use array-form plugins like
        // `plugins: ["@tailwindcss/postcss"]` which postcss-load-config
        // doesn't resolve (only object-form keys are resolved). We detect
        // this and resolve the strings to actual plugin functions, then
        // inject via css.postcss so Vite uses the resolved plugins.
        // Only do this if the user hasn't already set css.postcss inline.
        // oxlint-disable-next-line typescript/no-explicit-any
        let postcssOverride: { plugins: any[] } | undefined;
        if (!config.css?.postcss || typeof config.css.postcss === "string") {
          // `experimental.turbopackLocalPostcssConfig`: each file's nearest
          // config instead of the root's — see createLocalPostcssConfig.
          postcssOverride = nextConfig.turbopackLocalPostcssConfig
            ? createLocalPostcssConfig(root)
            : await resolvePostcssStringPlugins(root);
        }

        // Translate `sassOptions` from next.config into Vite's
        // `css.preprocessorOptions.scss` / `.sass` shape so SCSS variables
        // defined via `additionalData` / `prependData`, partials resolved
        // via `includePaths` / `loadPaths`, and a custom `implementation`
        // all behave the same as in Next.js. Next.js destructures these
        // keys before forwarding the rest to sass-loader; we mirror that
        // mapping so users who configured SCSS in next.config don't have
        // to duplicate it in vite.config.
        //
        // Reference: packages/next/src/build/webpack/config/blocks/css/index.ts
        const sassPreprocessorOptions = buildSassPreprocessorOptions(nextConfig.sassOptions);

        // Auto-inject @mdx-js/rollup when MDX files exist and no MDX plugin is
        // already configured. Applies remark/rehype plugins from next.config.
        hasUserMdxPlugin = pluginsFlat.some(
          (p: unknown) =>
            p &&
            typeof p === "object" &&
            "name" in p &&
            typeof p.name === "string" &&
            (p.name === "@mdx-js/rollup" || p.name === "mdx"),
        );
        if (
          !hasUserMdxPlugin &&
          hasMdxFiles(root, hasAppDir ? appDir : null, hasPagesDir ? pagesDir : null)
        ) {
          await ensureMdxDelegate("detected");
        }

        // Detect if this is a standalone SSR build (set by `vite build --ssr`
        // or `build.ssr` in config). SSR builds must NOT use manualChunks
        // because they use inlineDynamicImports which is incompatible.
        const isSSR = !!config.build?.ssr;
        const serverTranspilePackages = [
          ...(nextConfig?.turbopackTranspilePackages ?? []),
          ...(nextConfig?.optimizePackageImports ?? []),
        ];
        // Optimized barrels stay bundled even where other dependencies are
        // external, so their imports can still be rewritten.
        const optimizedPackageNames = getOptimizedPackageNames(nextConfig?.optimizePackageImports);
        pagesBundledPackages = new Set([...serverTranspilePackages, ...optimizedPackageNames]);
        pagesNitroExternalCandidates =
          hasNitroPlugin && hasPagesDir && nextConfig?.bundlePagesRouterDependencies !== true
            ? pagesExternalCandidates(root, pagesBundledPackages)
            : [];
        pagesNitroTracedPackages = undefined;
        const openTelemetryPackages = findOpenTelemetryPackages(root);
        registerNodeOpenTelemetryLoader =
          env.command === "build" &&
          !hasCloudflarePlugin &&
          !hasNitroPlugin &&
          instrumentationPath !== null &&
          openTelemetryPackages.includes("@opentelemetry/instrumentation") &&
          !serverTranspilePackages.includes("@opentelemetry/instrumentation") &&
          (() => {
            // The server registers the hook through ESM resolution, which
            // never reads NODE_PATH: only an installed copy counts.
            try {
              resolveInstalledPackage(root, "@opentelemetry/instrumentation/hook.mjs");
              return true;
            } catch {
              return false;
            }
          })();
        const nextServerExternal = mergeServerExternalPackages(
          nextConfig?.serverExternalPackages,
          serverTranspilePackages,
          openTelemetryPackages,
        );
        resolvedServerExternalPackages = nextServerExternal;
        // Under `ssr.external: true`, RSC bundles every optimized barrel so a
        // rewrite can stop at its "use client" leaves, including the subpath
        // barrels of SUBPATH_OPTIMIZE_PACKAGES. SSR bundles only the packages
        // the user listed: a default-list package bundled there would still
        // import its other dependencies as externals, which Node may not load.
        const bundledServerPackages = (names: readonly string[]): string[] => [
          ...PATCHED_SERVER_PACKAGES,
          ...names.filter((name) => !nextServerExternal.includes(name)),
        ];
        const rscBundledPackages = bundledServerPackages([
          ...optimizedPackageNames,
          ...SUBPATH_OPTIMIZE_PACKAGES,
        ]);
        const ssrBundledPackages = bundledServerPackages(
          getOptimizedPackageNames(nextConfig?.optimizePackageImports, { includeDefaults: false }),
        );
        const userServerExternalPackages = [...(nextConfig?.serverExternalPackages ?? [])];
        // React is externalized from the SSR build by default, like every
        // other server external, but `transpilePackages` opts a package back
        // into the bundle (#3485): a server compiled to a single file must not
        // need `react` / `react-dom` from node_modules at runtime.
        // Only `transpilePackages` opts a package into the bundle;
        // `optimizePackageImports` rewrites imports and must not move React.
        const userTranspilePackages = nextConfig?.transpilePackages ?? [];
        const ssrReactExternals = ["react", "react-dom", "react-dom/server"].filter(
          (entry) =>
            !userTranspilePackages.includes(entry) &&
            !userTranspilePackages.includes(entry.split("/")[0]!),
        );
        // Detect if this is a multi-environment build (App Router or Cloudflare).
        // In multi-env builds, manualChunks must only be set per-environment
        // (on the client env), not globally — otherwise it leaks into RSC/SSR
        // environments where it can cause asset resolution issues.
        const isMultiEnv = hasAppDir || hasCloudflarePlugin || hasNitroPlugin;
        const hasBuildInput = getBuildBundlerOptions(config.build)?.input !== undefined;
        // True when a dedicated client build environment exists to carry the
        // client-only `assetsInlineLimit` default; otherwise we apply it at the
        // top level (single-build client output) so RSC/SSR stay untouched.
        const shouldInjectPlainPagesEnvironments =
          !hasAppDir && !hasCloudflarePlugin && !isSSR && !hasBuildInput && !config.build?.lib;
        const hasClientBuildEnvironment =
          hasAppDir || hasCloudflarePlugin || hasNitroPlugin || shouldInjectPlainPagesEnvironments;
        // @vitejs/plugin-rsc defaults the client output to a fixed
        // "dist/client", so a `build.outDir` has to be carried over here. A
        // client outDir another plugin or the user set stays as it is.
        const clientOutDirConfig = options.clientOutDir
          ? { outDir: options.clientOutDir }
          : hasUserBuildOutDir && config.environments?.client?.build?.outDir === undefined
            ? { outDir: path.join(buildOutDir, "client") }
            : {};
        const clientAssetsDir = resolveAssetsDir(nextConfig.assetPrefix ?? "");
        // Next emits CSS url() deps as files, not inlined data URLs. A user's
        // explicit `build.assetsInlineLimit` always wins.
        clientAssetsInlineLimit = config.build?.assetsInlineLimit ?? 0;
        clientOutputFileNamesAssetsDir =
          (!isSSR && !isMultiEnv) ||
          hasAppDir ||
          hasCloudflarePlugin ||
          shouldInjectPlainPagesEnvironments
            ? clientAssetsDir
            : null;
        plainPagesSsrFileNamesAssetsDir =
          !isMultiEnv && shouldInjectPlainPagesEnvironments ? clientAssetsDir : null;
        topLevelFileNames = getOutputFileNames(getBuildBundlerOptions(config.build)?.output);
        environmentFileNames = Object.fromEntries(
          Object.entries(config.environments ?? {}).map(([environmentName, environment]) => [
            environmentName,
            getOutputFileNames(getBuildBundlerOptions(environment?.build)?.output),
          ]),
        );
        const devHmrConfig =
          config.server?.hmr === false
            ? false
            : {
                ...(typeof config.server?.hmr === "object" ? config.server.hmr : {}),
                overlay: false,
              };

        // Override the default postcss-modules FileSystemLoader so that
        // .scss/.sass files referenced via `composes: from` are preprocessed
        // through Sass before PostCSS scoping runs (spread into `css` below).
        // The `Loader` field is a postcss-modules option not reflected in
        // Vite's `CSSModulesOptions` type definition, hence the cast.
        //
        // Plugin `config` returns are merged *over* the user config, and
        // Vite's `mergeConfigRecursively` lets an object override a `false`
        // value — so injecting unconditionally would silently re-enable
        // CSS Modules for a user who set `css.modules: false`, and would
        // clobber a user-provided custom `Loader`. Skip injection in both
        // cases.
        const cssModulesOverride: { modules?: CSSModulesOptions } =
          config.css?.modules === false ||
          (typeof config.css?.modules === "object" && "Loader" in config.css.modules)
            ? {}
            : { modules: { Loader: sassComposesLoader.Loader } as CSSModulesOptions };

        // Vite prepends aliases returned by config hooks. Move the existing
        // explicit entries into our result so they stay ahead of inferred paths,
        // preserving array order, RegExp matchers, and custom resolvers.
        const explicitViteAliases = config.resolve?.alias;
        const userAliasEntries: Alias[] = Array.isArray(explicitViteAliases)
          ? explicitViteAliases
          : Object.entries(explicitViteAliases ?? {}).map(([find, replacement]) => ({
              find,
              replacement,
            }));
        // Aliases that take precedence over a tsconfig mapping with the same key.
        const tsconfigOverridingAliases: Record<string, string> = {
          ...nextConfig.aliases,
          ...nextShimMap,
          "vinext/server/pages-client-assets": _pagesClientAssetsPath,
          // shims/image-props.ts imports this slot for `images.loaderFile`.
          // Like Next.js (which aliases next/dist/shared/lib/image-loader
          // to the file), point it at the user's file, resolved against
          // the project root; otherwise keep vinext's `undefined` default.
          "vinext/shims/image-loader-file": resolveImageLoaderFile(nextConfig.images, root),
        };
        if (config.resolve) {
          // Vite retains the inline resolve object for server.restart(). Do not
          // remove aliases from that shared object when arranging this result.
          config.resolve = { ...config.resolve };
          delete config.resolve.alias;
        }

        const viteConfig: UserConfig = {
          ...(nextTsconfigForVite ? { tsconfig: nextTsconfigForVite } : {}),
          // Vite resolves `root` after every config hook. Hand it the root
          // resolved above, so a later plugin enabling resolve.preserveSymlinks
          // cannot leave Vite on the symlinked path while vinext uses the real one.
          root,
          // Disable Vite's default HTML serving - we handle all routing
          appType: "custom",
          ...(devCliLifecycleEnabled ? { [VINEXT_DEV_CLI_LIFECYCLE]: true } : {}),
          // Nitro serves requests itself and replaces the `rsc` dev environment
          // with one that has no module runner. Turn off @vitejs/plugin-rsc's
          // dev and preview request handlers, as Nitro's Vite RSC example does
          // with `rsc({ serverHandler: false })`. Otherwise requests Nitro passes
          // on crash in `environment.runner.import()` (#853), and `vite preview`
          // tries to import an RSC build from dist/server that Nitro never writes.
          // @cloudflare/vite-plugin sets the same option through `config.rsc`.
          ...(hasAppDir && hasNitroPlugin ? { rsc: { serverHandler: false as const } } : {}),
          // Cloudflare Pages builds need the shared builder configuration;
          // plain Pages builds add it after user config hooks determine whether
          // this is an application build or a single-environment target.
          ...(!hasAppDir && hasCloudflarePlugin
            ? { builder: { ...config.builder, sharedConfigBuild: true } }
            : {}),
          build: {
            // Emit asset files (CSS, etc.) referenced by SSR JS chunks.
            //
            // Vite defaults `environments.ssr.build.emitAssets` to `false`
            // because the SSR environment has `consumer: "server"`. With
            // code-split CSS (the default), the CSS plugin still rewrites
            // server-component CSS imports into `import "<hash>.css"`
            // statements in the SSR JS, then emits the CSS asset via
            // `emitFile`. The asset is subsequently stripped from the
            // bundle by Vite's `vite:asset` generateBundle hook because
            // `emitAssets` is false — leaving Node's ESM loader to crash
            // on the unresolvable import the first time `vinext start`
            // imports the SSR entry:
            //
            //   Error [ERR_MODULE_NOT_FOUND]: Cannot find module
            //     'dist/server/ssr/style.css'
            //     imported from 'dist/server/ssr/index.js'
            //
            // Setting `ssrEmitAssets: true` at the top level propagates
            // into `environments.ssr.build.emitAssets`. We use the
            // top-level form because Vite re-applies it during
            // `resolveConfig` (see `resolveConfig` in vite/src/node/config.ts)
            // and would otherwise overwrite any per-environment value we
            // tried to set in `environments.ssr.build`. `@vitejs/plugin-rsc`
            // already sets `emitAssets: true` on the `rsc` environment for
            // the same reason; this mirrors that for `ssr`. Affects only
            // the build pipeline.
            ssrEmitAssets: true,
            // Direct Vite to write build output under the canonical Next.js
            // layout so the on-disk path mirrors the emitted URL path:
            //   - empty `assetPrefix`     → `_next/static/`
            //   - path prefix (`/cdn`)    → `cdn/_next/static/`
            //   - absolute URL            → `_next/static/` (CDN serves it
            //                                directly via renderBuiltUrl)
            //
            // Pair with `experimental.renderBuiltUrl` below: the on-disk
            // layout matches the URL path so the Cloudflare ASSETS binding
            // and any static file server can resolve
            // `<assetPrefix?>/_next/static/...` requests directly, and
            // misses naturally fall through as plain-text 404s.
            assetsDir: clientAssetsDir,
            // Single-build client output has no client environment to carry the
            // default, so apply it at the top level. Multi-env builds set it on
            // `environments.client.build` below to avoid changing RSC/SSR asset
            // handling.
            ...(!isSSR && !hasClientBuildEnvironment
              ? { assetsInlineLimit: clientAssetsInlineLimit }
              : {}),
            ...withBuildBundlerOptions({
              // Suppress "Module level directives cause errors when bundled"
              // warnings for "use client" / "use server" directives. Our shims
              // and third-party libraries legitimately use these directives;
              // they are handled by the RSC plugin and are harmless in the
              // final bundle. We preserve any user-supplied onwarn so custom
              // warning handling is not lost.
              onwarn: (() => {
                const userOnwarn = getBuildBundlerOptions(config.build)?.onwarn;
                return (warning, defaultHandler) => {
                  if (
                    warning.code === "MODULE_LEVEL_DIRECTIVE" &&
                    (warning.message?.includes('"use client"') ||
                      warning.message?.includes('"use server"'))
                  ) {
                    return;
                  }
                  // Dynamic route pages that don't export generateStaticParams
                  // produce IMPORT_IS_UNDEFINED warnings because the virtual RSC
                  // entry unconditionally references mod?.generateStaticParams for
                  // every dynamic route. The ?. guards the access safely at runtime;
                  // suppress the build-time noise.
                  if (
                    warning.code === "IMPORT_IS_UNDEFINED" &&
                    warning.message?.includes("generateStaticParams")
                  ) {
                    return;
                  }
                  // proxy.ts / middleware.ts may export either a named handler
                  // or default export. The generated virtual entries probe both
                  // forms and validate at runtime, which can trigger noisy
                  // IMPORT_IS_UNDEFINED warnings when only one form exists.
                  // Match any file extension because findMiddlewareFile() scans
                  // all configured pageExtensions, not just .ts/.js.
                  if (
                    warning.code === "IMPORT_IS_UNDEFINED" &&
                    /Import `(?:default|proxy|middleware)` will always be undefined/.test(
                      warning.message ?? "",
                    ) &&
                    /\b(?:proxy|middleware)\.\w+\b/.test(warning.message ?? "") &&
                    (warning.message?.includes("virtual:vinext-rsc-entry") ||
                      warning.message?.includes("virtual:vinext-server-entry"))
                  ) {
                    return;
                  }
                  if (userOnwarn) {
                    userOnwarn(warning, defaultHandler);
                  } else {
                    defaultHandler(warning);
                  }
                };
              })(),
              // Enable aggressive tree-shaking for client builds.
              // See getClientTreeshakeConfig JSDoc for rationale.
              // Only apply globally for standalone client builds (Pages Router
              // CLI). For multi-environment builds (App Router, Cloudflare),
              // treeshake is set per-environment on the client env below to
              // avoid leaking into RSC/SSR environments where
              // moduleSideEffects: 'no-external' could drop server packages
              // that rely on module-level side effects.
              ...(!isSSR && !isMultiEnv
                ? {
                    treeshake: getClientTreeshakeConfig(),
                  }
                : {}),
              // Code-split client bundles: separate framework (React/ReactDOM),
              // vinext runtime (shims), and vendor packages into their own
              // chunks so pages only load the JS they need.
              // Only apply globally for standalone client builds (CLI Pages
              // Router). For multi-environment builds (App Router, Cloudflare),
              // manualChunks is set per-environment on the client env below
              // to avoid leaking into RSC/SSR environments.
              ...(!isSSR && !isMultiEnv ? { output: getClientOutputConfig() } : {}),
            }),
          },
          worker: {
            // Vite creates a fresh plugin container for every worker bundle.
            // Vite's config merge appends this factory to both current
            // factories and legacy plugin arrays, so return only vinext's
            // plugin here rather than copying user plugins and duplicating them.
            plugins: () => workerBundlePlugins(),
          },
          // Let OPTIONS requests pass through Vite's CORS middleware to our
          // route handlers so they can set the Allow header and run user-defined
          // OPTIONS handlers. Without this, Vite's CORS middleware responds to
          // OPTIONS with a 204 before the request reaches vinext's handler.
          // Keep Vite's default restrictive origin policy by explicitly
          // setting it. Without the `origin` field, `preflightContinue: true`
          // would override Vite's default and allow any origin.
          server: {
            // Generated caches and lockfiles are not HMR inputs. In particular,
            // creating OG WASM modules here must not restart the Cloudflare Worker.
            // Match independently of watch.cwd in both Chokidar and bundled dev.
            // Vite merges it with the user's watch options and ignored patterns.
            watch:
              config.server?.watch === null
                ? null
                : {
                    ignored: [VINEXT_GENERATED_DIR_RE],
                    exclude: [VINEXT_GENERATED_DIR_RE],
                  },
            cors: {
              preflightContinue: true,
              origin: /^https?:\/\/(?:(?:[^:]+\.)?localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/,
            },
            hmr: devHmrConfig,
          },
          // Configure SSR transform behaviour for Node targets.
          // - `external`: React packages are loaded natively by Node (CJS)
          //   rather than through Vite's ESM evaluator.
          // - `noExternal: true`: force everything else through Vite's
          //   transform pipeline so non-JS imports (CSS, images) from
          //   node_modules don't hit Node's native ESM loader.
          //   Any user-provided `ssr.noExternal` is intentionally superseded
          //   by this setting; only `ssr.external` entries escape Vite's transform.
          // Skip when targeting bundled runtimes (Cloudflare/Nitro bundle everything).
          // Also skip `noExternal: true` when the user opted into
          // `ssr.external: true` — they've explicitly asked for everything
          // external, and forcing `noExternal: true` here leaks down into
          // `environments.ssr.resolve.noExternal` (Vite uses top-level
          // `ssr.*` as the default for the per-env resolve config), which
          // makes Vite bundle React despite the user's intent and produces
          // the duplicate-React crashes documented in #1103.
          // This also resolves extensionless-import issues in packages like
          // `validator` (see #189) by routing them through Vite's resolver.
          ...(hasCloudflarePlugin || hasNitroPlugin
            ? {}
            : config.ssr?.external === true
              ? { ssr: { external: true as const, noExternal: ssrBundledPackages } }
              : {
                  ssr: {
                    external: [
                      ...ssrReactExternals,
                      ...ipaddrSsrExternal,
                      ...(Array.isArray(config.ssr?.external) ? config.ssr.external : []),
                      ...nextServerExternal,
                    ],
                    noExternal: true,
                  },
                }),
          resolve: {
            // Materialize simple tsconfig/jsconfig path aliases into resolve.alias
            // so Vite can transform import.meta.glob("@/...") and import(`@/...`).
            // tsconfig-derived entries carry a customResolver that keeps them out
            // of stylesheet resolution (see createTsconfigAliasCustomResolver).
            alias: [
              ...userAliasEntries,
              ...buildResolveAliasEntries(
                {
                  ...(swcHelpersAlias ? { "@swc/helpers/_": swcHelpersAlias } : {}),
                  // Pass-through keys shadow the broader keys they're more
                  // specific than, so they sort in with them.
                  ...(tsconfigPassThrough.length > 0
                    ? sortTsconfigAliasesBySpecificity({
                        ...tsconfigPathAliases,
                        ...Object.fromEntries(tsconfigPassThrough.map((find) => [find, find])),
                      })
                    : tsconfigPathAliases),
                  ...tsconfigOverridingAliases,
                },
                tsconfigPathAliases,
                tsconfigExactPathAliases,
                tsconfigOverridingAliases,
                tsconfigPathFallbacks,
                tsconfigExactPathFallbacks,
                tsconfigPassThrough,
                tsconfigExactPassThrough,
              ),
            ],
            // Dedupe React packages to prevent dual-instance errors.
            // When vinext is linked (npm link / bun link) or any dependency
            // brings its own React copy, multiple React instances can load,
            // causing cryptic "Invalid hook call" errors. This is a no-op
            // when only one copy exists.
            dedupe: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"],
            ...(shouldAutoEnableNativeTsconfigPaths ? { tsconfigPaths: true } : {}),
          },
          // NOTE: top-level optimizeDeps is now set below (after capturing
          // incoming values from earlier plugins) so both Pages Router and
          // App Router builds merge correctly.
          // Enable JSX in .js files. Next.js allows JSX in plain .js
          // files (Babel/SWC handle it transparently), but Vite 8's OXC
          // transform defaults exclude .js files (both via the filter
          // `exclude: /\.js$/` and by inferring `lang: "js"` from the
          // extension, which disables JSX parsing).
          //
          // We leave the OXC filter defaults alone (letting `.js` files be
          // excluded from `vite:oxc`) and instead handle `.js` files in a
          // separate `vinext:jsx-in-js` plugin that runs before `vite:oxc`.
          // That plugin transforms `.js` files with OXC using `lang: "jsx"`
          // so JSX syntax is parsed correctly, while TypeScript files
          // continue to use `vite:oxc`'s default `lang` inference.
          //
          // `typescript.onlyRemoveTypeImports: false` matches Next.js (SWC)
          // type-import elision: `import { type Metadata } from "next"` is
          // removed entirely when every specifier is type-only. Without it,
          // OXC honours `"verbatimModuleSyntax": true` from the app's tsconfig
          // (emitted stock by create-t3-app and other scaffolds) and keeps a
          // side-effect `import "next"` — which pulls the real Next.js server
          // runtime into the RSC graph, and pulls server-only modules into the
          // client bundle when a `"use client"` file imports only types from
          // them.
          oxc: {
            jsx: { runtime: "automatic" },
            typescript: { onlyRemoveTypeImports: false },
          },
          // Define env vars for client bundle
          define: defines,
          // Set base path if configured.
          //
          // `base` controls both the dev server URL prefix and the default
          // asset URL prefix in production. Routes live under `basePath`,
          // so we anchor `base` there. Asset URLs are then re-prefixed with
          // `assetPrefix` (when configured) via `experimental.renderBuiltUrl`
          // below — that keeps `basePath` and `assetPrefix` independent, as
          // they are in Next.js.
          ...(nextConfig.basePath ? { base: nextConfig.basePath + "/" } : {}),
          // When `assetPrefix` is configured, override Vite's default
          // `assetsURL = base + url` behaviour so emitted JS/CSS/asset URLs
          // start with the configured asset prefix and use Next.js's
          // canonical `_next/static/` directory convention. We also write
          // assets to disk under that same path layout (via `build.assetsDir`
          // above) so the Cloudflare ASSETS binding and any static file
          // server can serve them without runtime rewrites.
          //
          // When `assetPrefix` is empty, Vite's default `base + url`
          // composition already produces the correct `/_next/static/...`
          // URLs because `build.assetsDir` is `_next/static` — so this
          // override is only needed for the configured cases.
          //
          // See packages/vinext/src/utils/asset-prefix.ts for the helpers
          // and Next.js docs for the contract:
          // https://nextjs.org/docs/app/api-reference/config/next-config-js/assetPrefix
          ...(nextConfig.assetPrefix || nextConfig.deploymentId
            ? {
                experimental: {
                  // Vite also calls this for public/ files (e.g. `url(/icon.svg)`
                  // in CSS). Those are not emitted under `_next/static`, and
                  // Next.js never applies `assetPrefix` or `?dpl=` to them:
                  // return undefined so Vite keeps its `base + url` default.
                  renderBuiltUrl: (filename: string, context) =>
                    context.type === "public"
                      ? undefined
                      : renderVinextBuiltUrl(
                          filename,
                          nextConfig.assetPrefix,
                          nextConfig.deploymentId,
                          context.hostType,
                          context.hostId,
                        ),
                },
              }
            : {}),
          // Inject resolved PostCSS plugins (when found), any sassOptions
          // translated from next.config, and the Sass-aware CSS Modules Loader.
          // All end up on `css.*`, so we merge them into a single `css` object
          // rather than emitting `{ css: ... }` twice (the second would clobber
          // the first).
          //
          // The tilde importer is ALWAYS injected so that SCSS files can use
          // webpack-style `~pkg/file` (node_modules) and `~/path` (root)
          // imports that Next.js (sass-loader) supports out of the box.
          // See: test/e2e/app-dir/scss/npm-import-tilde and #1825.
          //
          // The `SassAwareFileSystemLoader` is injected as
          // `css.modules.Loader` (via `cssModulesOverride` above) so that
          // SCSS files referenced by
          // `composes: className from './other.module.scss'` are compiled
          // through Sass before CSS-module class scoping runs.  Without this,
          // raw SCSS variables (`$var: red;`) end up in the PostCSS output and
          // cause LightningCSS to fail with "Invalid empty selector" during
          // the production minification step.  See issue #1825.
          css: {
            ...(nextConfig.useLightningcss
              ? {
                  transformer: "lightningcss" as const,
                  lightningcss: {
                    ...(nextConfig.lightningCssFeatures.include
                      ? { include: nextConfig.lightningCssFeatures.include }
                      : {}),
                    ...(nextConfig.lightningCssFeatures.exclude
                      ? { exclude: nextConfig.lightningCssFeatures.exclude }
                      : {}),
                    // `@custom-media` is draft syntax behind lightningcss's
                    // `drafts.customMedia` parser flag. Like Next.js
                    // (lightningcss-loader `drafts`), enable it only when
                    // `custom-media-queries` is in the include mask after
                    // `exclude` is subtracted.
                    ...((nextConfig.lightningCssFeatures.include &
                      ~nextConfig.lightningCssFeatures.exclude &
                      lightningCssFeatureNamesToMask(["custom-media-queries"])) !==
                    0
                      ? { drafts: { customMedia: true } }
                      : {}),
                  },
                }
              : {}),
            ...(postcssOverride ? { postcss: postcssOverride } : {}),
            preprocessorOptions: (() => {
              // Tilde importer: strip the leading ~ and resolve the rest
              // either from node_modules (~pkg/...) or project root (~/).
              // Placed first so it runs before Vite's own internal importer,
              // which is appended at the end of `importers[]` by the vite:css
              // plugin (vite/src/node/plugins/css.ts makeScssWorker).
              const tildeImporter = createSassTildeImporter(root);
              const tsconfigPathImporters =
                createSassTsconfigPathImporters(sassTsconfigPathAliases);
              const cssUrlAssetImporter =
                env.command === "build" ? createSassCssUrlAssetImporter() : null;
              const userAdditionalData = sassPreprocessorOptions?.additionalData;
              const rawUserImporters = sassPreprocessorOptions?.importers as unknown;
              const userImporters = Array.isArray(rawUserImporters)
                ? rawUserImporters
                : rawUserImporters == null
                  ? []
                  : [rawUserImporters];

              // Base options shared by both .scss and .sass preprocessors.
              const baseOpts: SassPreprocessorOptions = {
                ...sassPreprocessorOptions,
                ...(cssUrlAssetImporter
                  ? {
                      additionalData: async (source: string, filename: string) => {
                        const withUserData =
                          typeof userAdditionalData === "function"
                            ? await userAdditionalData(source, filename)
                            : typeof userAdditionalData === "string"
                              ? `${userAdditionalData}${source}`
                              : source;
                        return cssUrlAssetImporter.rewriteImports(withUserData, filename);
                      },
                    }
                  : {}),
                // Preserve user importer precedence over vinext's optional
                // tsconfig-path extension. Vite's internal importer is appended
                // last by the vite:css plugin.
                //
                // Cast: the tilde importer implements the modern Sass
                // `FileImporter` shape structurally and user importers are
                // forwarded as-is. Vite's `importers` type resolves to the
                // concrete `sass` package types only when `sass` is
                // installed (it is `any` otherwise), so the array needs an
                // explicit cast to typecheck in both situations.
                importers: [
                  tildeImporter,
                  ...(cssUrlAssetImporter ? [cssUrlAssetImporter] : []),
                  ...userImporters,
                  ...tsconfigPathImporters,
                ] as SassPreprocessorOptions["importers"],
              };

              // Tilde CSS imports that user additionalData injects are
              // rewritten after it runs (it is prepended inside Sass, past the
              // vinext:sass-tilde-css-imports transform). Wrapping baseOpts'
              // additionalData composes with the CSS url() asset wrapper above.
              // The syntax picks indented parsing for `.sass` string data.
              const withTildeCssImports = (syntax: "scss" | "sass"): SassPreprocessorOptions =>
                userAdditionalData && baseOpts.additionalData
                  ? {
                      ...baseOpts,
                      additionalData: wrapSassTildeAdditionalData(
                        baseOpts.additionalData,
                        root,
                        syntax,
                      ),
                    }
                  : baseOpts;

              return {
                // Apply the same options to both `.scss` and `.sass` entry
                // points. Next.js's sass-loader rule matches /\.s[ca]ss$/,
                // so a single `sassOptions` block covers both syntaxes there.
                scss: withTildeCssImports("scss"),
                sass: withTildeCssImports("sass"),
              };
            })(),
            ...cssModulesOverride,
          },
        };

        // Collect user-provided ssr.external so we can propagate it into
        // both the RSC and SSR environment configs. Vite's `ssr.*` config
        // only applies to the default `ssr` environment, not custom ones
        // like `rsc`. Native addon packages (e.g. better-sqlite3) listed
        // in ssr.external must be externalized from ALL server environments.
        // Vite's SSROptions.external is `string[] | true`; handle both forms.
        //
        // Also merge in `serverExternalPackages` from next.config (and the
        // legacy `experimental.serverComponentsExternalPackages` alias). These
        // are packages that Next.js intentionally skips bundling and loads
        // natively — e.g. packages that import Node-specific entry points via
        // conditional exports (like `file-type` which exports `fileTypeFromFile`
        // only from its `node` condition, not from the universal `default` one).
        // Without externalizing them, Vite's optimizer picks the wrong export
        // condition and the build fails with MISSING_EXPORT errors.
        const userSsrExternal: string[] | true = Array.isArray(config.ssr?.external)
          ? [...config.ssr.external, ...nextServerExternal]
          : config.ssr?.external === true
            ? true
            : nextServerExternal;
        const externalizeSsrReactInDev =
          env.command === "serve" && !hasCloudflarePlugin && !hasNitroPlugin;

        // Capture top-level optimizeDeps populated by earlier plugins
        // (e.g. @lingui/vite-plugin) so we merge rather than overwrite.
        // Moved above the hasAppDir branch so both Pages Router and App
        // Router code paths can use these values.
        const incomingExclude: string[] =
          (config.optimizeDeps?.exclude as string[] | undefined) ?? [];
        const incomingInclude: string[] =
          (config.optimizeDeps?.include as string[] | undefined) ?? [];

        // Merge incoming excludes into the top-level optimizeDeps so
        // Pages Router builds (which don't set per-environment configs)
        // also preserve entries from earlier plugins.
        // Build a rolldown plugin for shims resolved via resolveId instead
        // of resolve.alias. The dep optimizer's bundler uses its own
        // rolldown pipeline (not the Vite plugin pipeline), so it needs
        // these aliases injected separately. See #834.
        const depOptimizeAliasPlugin = {
          name: "vinext:dep-optimize-alias",
          resolveId(id: string) {
            const shimBase = _reactServerShims.get(id);
            if (shimBase !== undefined) {
              return resolveShimModulePath(shimsDir, publicNextShimModule(shimBase));
            }
          },
        };
        const depOptimizeNodeEnvOptions = getDepOptimizeNodeEnvOptions(nodeEnvDefine);
        // Apply the define to the default optimizer and explicitly to server
        // environments, where Vite's keepProcessEnv default prevents replacement.
        viteConfig.optimizeDeps = {
          // @tailwindcss/oxide contains native .node bindings that Rolldown cannot process
          exclude: mergeOptimizeDepsExclude(
            incomingExclude,
            // The Pages Router client entry imports next/router, so the
            // optimizer pre-bundles its runtime and the app's next/* shims
            // together, sharing one copy of their module state in fewer
            // requests. The App Router runtime loads raw, so its shims must too.
            hasAppDir ? shimOptimizeDepsExclude : VINEXT_OPTIMIZE_DEPS_EXCLUDE,
            ["@tailwindcss/oxide"],
          ),
          ...(incomingInclude.length > 0 ? { include: incomingInclude } : {}),
          ...depOptimizeNodeEnvOptions,
          rolldownOptions: {
            ...depOptimizeNodeEnvOptions.rolldownOptions,
            // vite-plugin-commonjs's pre-bundle plugin runs in this optimizer.
            // The alias plugin would inline excluded shims into App Router deps.
            plugins: hasAppDir
              ? [commonJsProloguePlugin, commonJsEsmFacadeOptimizeDepsPlugin]
              : [
                  depOptimizeAliasPlugin,
                  commonJsProloguePlugin,
                  commonJsEsmFacadeOptimizeDepsPlugin,
                ],
          },
        };
        pagesOptimizeEntries = !hasAppDir
          ? [
              ...(hasPagesDir
                ? routeSourceOptimizeEntries(toRelativeFileEntry(root, pagesDir))
                : []),
              ...[projectInstrumentationPath, instrumentationClientPath].flatMap((entry) =>
                entry ? [toRelativeFileEntry(root, entry)] : [],
              ),
            ]
          : [];
        // Some build options suppress the dedicated plain-Pages client
        // environment. During dev, Vite then uses its default client
        // environment, so seed that optimizer at the top level instead.
        if (
          env.command === "serve" &&
          !hasAppDir &&
          !hasCloudflarePlugin &&
          !shouldInjectPlainPagesEnvironments
        ) {
          viteConfig.optimizeDeps.include = [...new Set([...incomingInclude, "react-dom/client"])];
        }

        // If app/ directory exists, configure RSC environments
        if (hasAppDir) {
          // Compute optimizeDeps.entries so Vite discovers server-side
          // dependencies at startup instead of on first request. Without
          // this, deps imported in rsc/ssr environments are found lazily,
          // causing re-optimisation cascades and runtime errors (e.g.
          // "Invalid hook call" from duplicate React instances).
          // The entries must be relative to the project root.
          const relAppDir = path.relative(root, appDir);
          const appEntries = routeSourceOptimizeEntries(relAppDir);
          const explicitInstrumentationEntries = [
            instrumentationPath,
            instrumentationClientPath,
          ].flatMap((entry) => (entry ? [toRelativeFileEntry(root, entry)] : []));
          const optimizeEntries = [...new Set([...appEntries, ...explicitInstrumentationEntries])];
          // Pages Router modules render in ssr and hydrate in client, never in
          // rsc. Without these, each dependency only pages/ imports is found on
          // the first request for its page, re-optimizing and reloading.
          const ssrAndClientOptimizeEntries = hasPagesDir
            ? [
                ...optimizeEntries,
                ...routeSourceOptimizeEntries(toRelativeFileEntry(root, pagesDir)),
              ]
            : optimizeEntries;
          const additionalRscOptimizeIncludes: string[] = [];
          if (
            env.command === "serve" &&
            hasCloudflarePlugin &&
            nextConfig?.aliases["next-intl/config"] &&
            !(
              config.environments?.rsc?.optimizeDeps?.noDiscovery ??
              config.optimizeDeps?.noDiscovery
            )
          ) {
            // Work around plugin-rsc's root probes discovering next-intl's
            // dependencies during the first render. Only root-resolvable deps
            // trigger this; isolated pnpm dependencies need no extra includes.
            // https://github.com/vitejs/vite-plugin-react/issues/1473
            // Only installed packages count, not pnpm's NODE_PATH.
            const excluded = [
              ...incomingExclude,
              ...(config.environments?.rsc?.optimizeDeps?.exclude ?? []),
            ];
            for (const id of [
              "@formatjs/intl-localematcher",
              "negotiator",
              "@formatjs/fast-memoize",
              "intl-messageformat",
            ]) {
              if (excluded.includes(id)) continue;
              try {
                resolveInstalledPackage(root, id);
                additionalRscOptimizeIncludes.push(id);
              } catch {}
            }
          }
          const additionalClientOptimizeIncludes: string[] = [];
          let hasNextIntl = Boolean(nextConfig?.aliases["next-intl/config"]);
          if (env.command === "serve" && !hasNextIntl) {
            // pnpm's NODE_PATH can make unrelated workspace packages resolvable.
            // Config-free apps must declare next-intl before adding its includes.
            try {
              const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
              hasNextIntl = [
                "dependencies",
                "devDependencies",
                "optionalDependencies",
                "peerDependencies",
              ].some((field) => Object.hasOwn(pkg[field] ?? {}, "next-intl"));
            } catch {}
          }
          if (
            env.command === "serve" &&
            hasNextIntl &&
            !(
              config.environments?.client?.optimizeDeps?.noDiscovery ??
              config.optimizeDeps?.noDiscovery
            )
          ) {
            const excluded = [
              ...incomingExclude,
              ...(config.environments?.client?.optimizeDeps?.exclude ?? []),
            ];
            // RSC exposes next-intl's private provider and Link modules as raw
            // client references. Prebundle use-intl's available entry points so these
            // references share the same context as optimized application imports.
            try {
              const nextIntlDir = path.dirname(resolveInstalledPackage(root, "next-intl"));
              for (const id of [
                "use-intl",
                "use-intl/react",
                // next-intl 3.x uses private provider and locale-hook exports.
                "use-intl/_IntlProvider",
                "use-intl/_useLocale",
              ]) {
                const include = `next-intl > ${id}`;
                if (
                  excluded.includes("use-intl") ||
                  excluded.includes(id) ||
                  excluded.includes(include)
                )
                  continue;
                try {
                  resolveInstalledPackage(nextIntlDir, id);
                  additionalClientOptimizeIncludes.push(include);
                } catch {}
              }
            } catch {}
          }
          // vinext:config runs before plugin-rsc's config hook, so these are
          // the rsc excludes nobody but plugin-rsc's framework crawl adds later.
          explicitRscOptimizeDepsExclude = new Set([
            ...incomingExclude,
            ...shimOptimizeDepsExclude,
            ...userServerExternalPackages,
            ...(config.environments?.rsc?.optimizeDeps?.exclude ?? []),
          ]);
          const appClientInput: Record<string, string> = { index: VIRTUAL_APP_BROWSER_ENTRY };
          if (hasPagesDir) {
            appClientInput["vinext-client-entry"] = VIRTUAL_CLIENT_ENTRY;
          }

          // Nitro leaves the rsc and ssr dev environments with plugin-rsc's
          // `noExternal` package list instead of `noExternal: true`. Vite then
          // externalizes a bare import that is not an alias before resolveId
          // runs, so when `next` is installed the resolveId-only shims
          // (next/navigation, next/error) load real Next.js instead of vinext.
          // Keep `next` in Vite's pipeline, as the Node environments below do.
          const nitroDevEnvironmentResolve =
            hasNitroPlugin && env?.command === "serve" ? { resolve: { noExternal: ["next"] } } : {};

          viteConfig.environments = {
            rsc: {
              // Nitro bundles the server output itself, but Vite would still
              // externalize node_modules dependencies here and Nitro would then
              // resolve them without the "react-server" condition (#3219).
              // Bundle them in the RSC environment so package export
              // conditions apply, keeping the resolved server externals (the
              // caller's `serverExternalPackages` included) external, as the
              // non-Nitro branch below does. Cloudflare's plugin already
              // bundles its worker environments.
              //
              // A linked workspace package stays bundled even when listed: Next
              // only opts an App Router request out of bundling when its
              // resolved file sits under `node_modules/<name>/`
              // (build/handle-externals.ts:293-297, optOutBundlingPackageRegex
              // is matched against the resolved path), and Nitro never traces
              // a linked package into `.output/server/node_modules`, so an
              // external one could not load at runtime. Before this branch
              // existed, Vite's own default left linked packages bundled too.
              ...(hasNitroPlugin && !hasCloudflarePlugin && userSsrExternal !== true
                ? {
                    resolve: {
                      noExternal: true as const,
                      external: userSsrExternal.filter(
                        (name) => !isLinkedWorkspacePackage(root, name),
                      ),
                    },
                  }
                : nitroDevEnvironmentResolve),
              ...(hasCloudflarePlugin || hasNitroPlugin
                ? {}
                : {
                    resolve: {
                      // Externalize native/heavy packages so the RSC environment
                      // loads them natively via Node rather than through Vite's
                      // ESM module evaluator (which can't handle native addons).
                      // Note: Do NOT externalize react/react-dom here — they must
                      // be bundled with the "react-server" condition for RSC.
                      // Skip when targeting bundled runtimes (Cloudflare/Nitro).
                      external:
                        userSsrExternal === true
                          ? true
                          : [
                              "satori",
                              "@resvg/resvg-js",
                              "yoga-wasm-web",
                              ...(env?.command === "serve" && _canExternalizeAppRscHandler
                                ? [
                                    "vinext/server/app-rsc-combined-handler",
                                    "vinext/server/app-rsc-handler",
                                  ]
                                : []),
                              ...userSsrExternal,
                            ],
                      // Force all node_modules through Vite's transform pipeline
                      // so non-JS imports (CSS, images) don't hit Node's native
                      // ESM loader. Matches Next.js behavior of bundling everything.
                      // Packages in `external` above take precedence per Vite rules.
                      // When user sets `ssr.external: true`, only packages vinext
                      // must patch and optimized barrels stay in the pipeline.
                      noExternal: userSsrExternal === true ? rscBundledPackages : (true as const),
                    },
                  }),
              optimizeDeps: {
                // Packages the app lists in `serverExternalPackages` are
                // loaded by the runtime resolver, never pre-bundled: a dual
                // CJS/ESM package such as `file-type` breaks Rolldown's
                // pre-bundle interop (MISSING_EXPORT) while the runtime loads
                // it fine (#3236). Next.js's default external list stays
                // optimized, so CommonJS defaults keep their conversion.
                exclude: mergeOptimizeDepsExclude(
                  incomingExclude,
                  shimOptimizeDepsExclude,
                  userServerExternalPackages,
                ),
                entries: optimizeEntries,
                // plugin-rsc pre-includes server.edge and static.edge for the
                // Flight runtime it selects: its vendored copy, or an app-installed
                // react-server-dom-webpack. Naming the package here would warn
                // when only the vendored copy is installed.
                include: [...new Set([...incomingInclude, ...additionalRscOptimizeIncludes])],
                ...depOptimizeNodeEnvOptions,
              },
              build: {
                outDir: options.rscOutDir ?? path.join(buildOutDir, "server"),
                ...withBuildBundlerOptions({
                  input: { index: VIRTUAL_RSC_ENTRY },
                  // Split React (and the RSC flight runtime) into a dedicated
                  // CSS-free "framework" chunk so `app/global-not-found.tsx`
                  // imports that chunk for its React helpers instead of the RSC
                  // entry chunk — which carries the root layout's CSS. Without
                  // this, global-not-found inherits the layout's stylesheet and
                  // the route-miss 404 document resolves the cascade to the
                  // layout's rules instead of global-not-found's (issue #1549).
                  output: createRscFrameworkChunkOutputConfig(),
                }),
              },
            },
            ssr: {
              ...nitroDevEnvironmentResolve,
              ...(hasCloudflarePlugin || hasNitroPlugin
                ? {}
                : {
                    resolve: {
                      external:
                        userSsrExternal === true
                          ? true
                          : [
                              ...userSsrExternal,
                              ...ipaddrSsrExternal,
                              // Node can load the SSR React runtime natively.
                              // Keeping it out of Vite's transform graph avoids
                              // reparsing the large Flight client decoder.
                              ...(externalizeSsrReactInDev ? SSR_EXTERNAL_REACT_ENTRIES : []),
                            ],
                      // Force all node_modules through Vite's transform pipeline
                      // so non-JS imports (CSS, images) don't hit Node's native
                      // ESM loader. Matches Next.js behavior of bundling everything.
                      // When user sets `ssr.external: true`, only packages vinext
                      // must patch and optimized barrels stay in the pipeline.
                      noExternal: userSsrExternal === true ? ssrBundledPackages : (true as const),
                    },
                  }),
              optimizeDeps: {
                // When userSsrExternal === true, exclude React from the SSR
                // optimizer so plugin-rsc's crawlFrameworkPkgs doesn't pre-bundle
                // a duplicate React copy into deps_ssr/. The SSR env loads React
                // via Node's resolver instead, sharing one instance with the
                // renderer and any 'use client' module SSR'd through it. See
                // https://github.com/cloudflare/vinext/issues/1103.
                //
                // `ipaddr.js` is imported by the next/image client shim for
                // server-side private-IP validation. Node dev externalizes it via
                // resolve.external above (production builds bundle it); excluding
                // it from the dep optimizer prevents Vite from pre-bundling it on
                // first request (and the resulting "new dependencies optimized"
                // full reload).
                // On bundled runtimes (Cloudflare/Nitro) the runtime build
                // bundles it anyway, so excluding it from the dev optimizer
                // is still correct — it just defers handling to the runtime
                // resolver instead of the SSR pre-bundle step.
                //
                // React is also excluded when Node dev externalizes it above.
                // This keeps the optimizer from creating a second React copy
                // while the renderer and client modules use the native one.
                exclude: mergeOptimizeDepsExclude(
                  incomingExclude,
                  shimOptimizeDepsExclude,
                  // As in the RSC environment: never pre-bundle the app's
                  // declared server externals.
                  userServerExternalPackages,
                  ["ipaddr.js"],
                  userSsrExternal === true || externalizeSsrReactInDev
                    ? SSR_EXTERNAL_REACT_ENTRIES
                    : [],
                ),
                // plugin-rsc pre-includes react-dom/server.edge and static.edge,
                // but the SSR entry imports the condition-resolved entries so
                // Node loads React's Node renderer. Where React is optimized
                // (Nitro dev), pre-include those so they are not discovered on
                // the first request. Cloudflare resolves them to the .edge
                // entries (vinext:cloudflare-react-dom-edge).
                ...(userSsrExternal === true || externalizeSsrReactInDev || hasCloudflarePlugin
                  ? {}
                  : { include: ["react-dom/server", "react-dom/static"] }),
                entries: ssrAndClientOptimizeEntries,
                ...depOptimizeNodeEnvOptions,
              },
              build: {
                outDir: options.ssrOutDir ?? path.join(buildOutDir, "server", "ssr"),
                ...withBuildBundlerOptions({
                  input: { index: VIRTUAL_APP_SSR_ENTRY },
                }),
              },
            },
            client: {
              // Explicitly mark as client consumer so other plugins (e.g. Nitro)
              // can detect this during configEnvironment hooks — before Vite
              // applies the default consumer based on environment name.
              // Without this, Nitro's configEnvironment creates a server-side
              // service for the client environment, causing virtual module
              // imports to leak to Node's native ESM loader (ERR_UNSUPPORTED_ESM_URL_SCHEME).
              consumer: "client",
              optimizeDeps: {
                // Exclude server-external packages from the client dep optimizer.
                // These packages are server-only by design (listed in next.config's
                // `serverExternalPackages`). If the client optimizer crawls into
                // them through app/ entries, it will use browser export conditions
                // and pick the wrong conditional export (e.g. `file-type` exports
                // `fileTypeFromFile` only from its `node` condition via `index.js`,
                // but the browser optimizer resolves to `core.js` which lacks it,
                // causing MISSING_EXPORT build failures).
                exclude: mergeOptimizeDepsExclude(
                  incomingExclude,
                  shimOptimizeDepsExclude,
                  nextServerExternal,
                ),
                // Crawl app/ and pages/ source files up front so client-only
                // deps imported by user components are discovered during startup
                // instead of triggering a late re-optimisation + full page reload.
                entries: ssrAndClientOptimizeEntries,
                // React packages aren't crawled from app/ source files,
                // so must be pre-included to avoid late discovery (#25).
                include: [
                  ...new Set([
                    ...incomingInclude,
                    ...additionalClientOptimizeIncludes,
                    "react",
                    "react-dom",
                    "react-dom/client",
                    "react/jsx-runtime",
                    "react/jsx-dev-runtime",
                  ]),
                ],
                // The client scanner also crawls app/ source files, so it
                // needs the same JSX-in-`.js` handling (moduleTypes/loader) as
                // the server optimizers. See getDepOptimizeNodeEnvOptions.
                ...depOptimizeNodeEnvOptions,
              },
              build: {
                // Production App Router rendering needs Vite's client manifest
                // to resolve next/dynamic module IDs to the exact JS/CSS files
                // that should be preloaded when a dynamic boundary renders.
                // Cloudflare builds also use it to inject lazy chunk metadata
                // into the Worker entry.
                ...clientOutDirConfig,
                manifest: true,
                ...(hasPagesDir ? { ssrManifest: true } : {}),
                // Client-scoped so RSC/SSR keep their normal asset handling
                // unless the user configured Vite globally.
                assetsInlineLimit: clientAssetsInlineLimit,
                ...withBuildBundlerOptions({
                  input: appClientInput,
                  output: getClientOutputConfig(true, hasPagesDir),
                  treeshake: getClientTreeshakeConfig(),
                }),
              },
            },
          };
        } else if (hasCloudflarePlugin) {
          // Pages Router on Cloudflare Workers: add a client environment
          // so the multi-environment build produces client JS bundles
          // alongside the worker. Without this, only the worker is built
          // and there's no client-side hydration.
          viteConfig.environments = {
            client: {
              consumer: "client",
              optimizeDeps: {
                include: ["react-dom/client"],
                ...(pagesOptimizeEntries.length > 0 ? { entries: pagesOptimizeEntries } : {}),
                ...depOptimizeNodeEnvOptions,
              },
              build: {
                ...clientOutDirConfig,
                manifest: true,
                ssrManifest: true,
                assetsInlineLimit: clientAssetsInlineLimit,
                ...withBuildBundlerOptions({
                  input: { index: VIRTUAL_CLIENT_ENTRY },
                  output: getClientOutputConfig(),
                  treeshake: getClientTreeshakeConfig(),
                }),
              },
            },
          };
        } else if (shouldInjectPlainPagesEnvironments) {
          // Plain Pages Router (Node): define client + ssr environments so
          // createBuilder + buildApp() produces both dist/client and
          // dist/server/entry.js. Without this, buildApp() only sees the
          // default client environment and never builds the server entry.
          // Guard with !isSSR and no explicit input so legacy vite.build()
          // calls that specify their own input (tests, hybrid build step)
          // still work via the single-build path — injecting environments
          // alongside an explicit build input conflicts with the caller's intent.
          const plainPagesEnvironments: UserConfig["environments"] = {
            client: {
              consumer: "client",
              optimizeDeps: {
                include: ["react-dom/client"],
                ...(pagesOptimizeEntries.length > 0 ? { entries: pagesOptimizeEntries } : {}),
                ...depOptimizeNodeEnvOptions,
              },
              build: {
                outDir: options.clientOutDir ?? path.join(buildOutDir, "client"),
                manifest: true,
                ssrManifest: true,
                assetsInlineLimit: clientAssetsInlineLimit,
                ...withBuildBundlerOptions({
                  input: { index: VIRTUAL_CLIENT_ENTRY },
                  output: getClientOutputConfig(),
                  treeshake: getClientTreeshakeConfig(),
                }),
              },
            },
            ssr: {
              resolve: {
                external: [...ssrReactExternals, ...ipaddrSsrExternal, ...nextServerExternal],
                noExternal: true as const,
              },
              optimizeDeps: {
                // `ipaddr.js` is imported by the next/image shim for
                // private-IP validation and is externalized in dev via
                // resolve.external above (production builds bundle it).
                // Excluding it from the SSR dep optimizer avoids the "new
                // dependencies optimized" full reload the first time a Pages
                // Router page renders an <Image>.
                exclude: mergeOptimizeDepsExclude(incomingExclude, shimOptimizeDepsExclude, [
                  "ipaddr.js",
                ]),
                ...depOptimizeNodeEnvOptions,
              },
              build: {
                outDir: path.join(buildOutDir, "server"),
                ...withBuildBundlerOptions({
                  // Nitro dispatches the SSR service as a WinterCG fetch handler;
                  // the Node server instead consumes the generated context bag.
                  input: {
                    index: hasNitroPlugin ? VIRTUAL_WORKER_ENTRY : VIRTUAL_SERVER_ENTRY,
                  },
                  output: {
                    entryFileNames: "entry.js",
                  },
                }),
              },
            },
          };
          // Expose these environments to following config hooks, including
          // plugins that customize the SSR environment for plain Pages builds.
          originalPlainPagesEnvironments = config.environments;
          viteConfig.environments = plainPagesEnvironments;
          hasPlainPagesBuildEnvironments = env.command === "build";
        }

        if (pagesOptimizeEntries.length > 0 && !hasCloudflarePlugin) {
          viteConfig.optimizeDeps = {
            ...viteConfig.optimizeDeps,
            entries: pagesOptimizeEntries,
          };
        }

        return viteConfig;
      },

      configEnvironment(name, config, env) {
        if (name === "client" && nextConfig.output === "export" && nextConfig.basePath) {
          // Vite normally copies publicDir into the client output root. Static
          // exports are served verbatim, so files requested below basePath must
          // live in that same on-disk namespace. Defer the copy to writeBundle,
          // where we can target dist/client/<basePath> instead.
          config.build ??= {};
          copyPublicDirIntoStaticExportBasePath = config.build.copyPublicDir !== false;
          config.build.copyPublicDir = false;
        }

        const isClientConsumer = name === "client" || config.consumer === "client";
        // With enablePrerenderSourceMaps, Next.js source-maps the errors user
        // code throws while it prerenders, and prints their code frames
        // (export/worker.ts:407, server/patch-error-inspect.ts). Its server
        // chunks carry source maps for that; vinext's server bundles get them
        // here, so the prerender server's Node.js maps the stacks
        // (build/lifecycle.ts, build/user-error-report.ts). A sourcemap the
        // app configures itself wins.
        if (
          !isClientConsumer &&
          env.command === "build" &&
          nextConfig.enablePrerenderSourceMaps &&
          config.build?.sourcemap === undefined
        ) {
          config.build ??= {};
          config.build.sourcemap = true;
        }
        if (isClientConsumer && hasAppDir) {
          // Covers client environments vinext does not create.
          config.optimizeDeps ??= {};
          config.optimizeDeps.exclude = mergeOptimizeDepsExclude(
            config.optimizeDeps.exclude ?? [],
            shimOptimizeDepsExclude,
          );
        }

        if (!isClientConsumer) {
          // optimizeDeps runs its own Rolldown pipeline, outside Vite's plugin
          // container. Register only the thin adapter for the same module-
          // identity capability; parsing, dependency classification, marker
          // state, and emitted identity finalization stay shared with Vite.
          config.optimizeDeps ??= {};
          config.optimizeDeps.rolldownOptions ??= {};
          const configuredPlugins = config.optimizeDeps.rolldownOptions.plugins;
          config.optimizeDeps.rolldownOptions.plugins = [
            ...(Array.isArray(configuredPlugins)
              ? configuredPlugins
              : configuredPlugins
                ? [configuredPlugins]
                : []),
            // Before Vite's own optimizer plugins, so `punycode/` reaches the
            // userland package instead of the excluded builtin (#720).
            createBuiltinUserlandRequirePlugin(),
            importMetaUrlCapability.optimizeDepsPlugin,
            createShimRequirePlugin(),
            // The RSC environment pre-bundles the Flight server in dev.
            flightSchedulerOptimizeDepsPlugin,
          ];
          // Covers server environments vinext does not create, such as other
          // plugins' Worker environments.
          config.optimizeDeps.exclude = mergeOptimizeDepsExclude(
            config.optimizeDeps.exclude ?? [],
            shimOptimizeDepsExclude,
          );
        }

        if (
          isServeCommand &&
          hasCloudflarePlugin &&
          hasPagesDir &&
          !hasAppDir &&
          name !== "client"
        ) {
          // The Cloudflare plugin owns the Worker dev environment. Seed it
          // with Pages Router server entries so Vite does not discover vinext's
          // Worker entry and React's CJS edge renderer on the first request,
          // trigger a full reload, and execute raw CJS in the Worker module
          // runner.
          config.optimizeDeps ??= {};
          config.optimizeDeps.entries = mergeStringArrayValues(
            config.optimizeDeps.entries,
            pagesOptimizeEntries,
          );
          config.optimizeDeps.include = mergeStringArrayValues(
            config.optimizeDeps.include,
            PAGES_CLOUDFLARE_WORKER_OPTIMIZE_DEPS_INCLUDE,
          );
          config.optimizeDeps.exclude = mergeOptimizeDepsExclude(
            config.optimizeDeps.exclude ?? [],
            PAGES_CLOUDFLARE_WORKER_OPTIMIZE_DEPS_EXCLUDE,
          );
        }

        const configuredExtensions =
          name === "client"
            ? nextConfig.resolveExtensions
            : hasNitroPlugin && name === "nitro"
              ? null
              : nextConfig.serverResolveExtensions;
        // Nitro's final environment bundles its own preset entry; app code is
        // already built in the RSC/SSR service environments. Keep Vite's
        // defaults here so app-specific replacement extensions cannot hide a
        // framework entry such as the Bun preset's extensionless `.mjs` file.
        // Explicit resolver extensions replace vinext's defaults, matching
        // Next.js/Turbopack semantics; callers who override them must include
        // `.cjs`/`.cts` if they need extensionless imports of CJS config files.
        const extensions =
          configuredExtensions === null
            ? buildViteResolveExtensions(config.resolve?.extensions)
            : normalizeViteResolveExtensions(configuredExtensions);
        config.resolve ??= {};
        config.resolve.extensions = extensions;
        return null;
      },

      async configResolved(config) {
        // Config-loaded plugins claim only after Vite identifies the loaded
        // file. An unused vinext() or a nested server with its own bundled
        // plugin instance may otherwise take the outer CLI's reservation.
        if (
          isServeCommand &&
          !(config as ResolvedConfig & { [VINEXT_DEV_CLI_LIFECYCLE]?: true })[
            VINEXT_DEV_CLI_LIFECYCLE
          ] &&
          config.configFile &&
          isViteCliConfigFile(config.configFile, config.inlineConfig)
        ) {
          if (claimViteCliDevInvocation(config.root, false, true)) {
            (config as ResolvedConfig & { [VINEXT_DEV_CLI_LIFECYCLE]?: true })[
              VINEXT_DEV_CLI_LIFECYCLE
            ] = true;
            if (!config.server.middlewareMode) applyDevServerDefaults(config.server, {});
          }
        }
        if (isServeCommand) {
          // Wait for all config/configEnvironment hooks before adding optional
          // defaults, so other plugins' explicit includes and opt-outs win.
          // Optimizers are created afterward, so these are still startup includes.
          const optionalWarnings = new Set<string>();
          const isExcludedShim = (depId: string) =>
            shimOptimizeDepsExclude.some((excluded) => {
              if (depId === excluded || depId.startsWith(`${excluded}/`)) return true;
              // Vite expands a glob include such as next/* after this hook, from
              // the installed package's files. path.matchesGlob needs Node
              // 22.5, so older versions drop any glob over a shim package.
              if (!/[*?[\]{}()!]/.test(depId)) return false;
              const pkgName = depId
                .split("/")
                .slice(0, depId.startsWith("@") ? 2 : 1)
                .join("/");
              if (excluded !== pkgName && !excluded.startsWith(`${pkgName}/`)) return false;
              return typeof path.matchesGlob !== "function" || path.matchesGlob(excluded, depId);
            });
          for (const [name, environment] of Object.entries(config.environments)) {
            const optimizer = environment.optimizeDeps;
            const isClient = (environment.consumer ?? name) === "client";
            // Vite disables a noDiscovery optimizer without includes.
            const optimizerActive = !optimizer.noDiscovery || !!optimizer.include?.length;
            // Vite pre-bundles an included specifier even when it is also
            // excluded, so an app's or plugin's include of a shim specifier
            // would bring back the duplicate shim module state.
            if (optimizer.include && (!isClient || hasAppDir)) {
              optimizer.include = optimizer.include.filter(
                (id) => !isExcludedShim(id.slice(id.lastIndexOf(">") + 1).trim()),
              );
            }
            // rsc on Cloudflare: plugin-rsc's root probes register every
            // dependency of a framework package it excluded as a late
            // discovery, and the Workers runner hangs on the re-optimizations
            // (#2813). Directive-free ones go back to the scanner instead, so
            // the first optimize bundles their whole graph.
            if (
              hasAppDir &&
              name === "rsc" &&
              hasCloudflarePlugin &&
              !optimizer.noDiscovery &&
              optimizer.exclude?.length
            ) {
              const prebundlable = new Set(
                findPrebundlableFrameworkExcludes(
                  optimizer.exclude,
                  config.root,
                  explicitRscOptimizeDepsExclude,
                ),
              );
              if (prebundlable.size > 0) {
                optimizer.exclude = optimizer.exclude.filter((id) => !prebundlable.has(id));
              }
            }
            // rsc: the multi-stage host-entry transform re-exports the
            // adapter's Worker entry, which the scanner never sees. Without
            // these, the first Worker import re-optimizes and reloads before
            // dev is ready. The copy checks compare real paths, so they are
            // skipped when preserveSymlinks keeps symlinked copies distinct.
            // Nitro and plain Node dev have no host entry and are unaffected.
            const hostEntryIncludes =
              hasAppDir &&
              name === "rsc" &&
              hasCloudflarePlugin &&
              !optimizer.noDiscovery &&
              !environment.resolve.preserveSymlinks &&
              matchedMultiStageOutput
                ? collectHostEntryOptimizeDepsIncludes(
                    matchedMultiStageOutput.entry,
                    config.root,
                    config.resolve.alias,
                  ).filter((id) => !isExcludedShim(id))
                : null;
            // The excluded shims' own dependencies are required whenever the
            // client optimizer runs, since a filtered next/image include no
            // longer brings ipaddr.js with it. noDiscovery only opts out of the
            // App Router defaults.
            const optionalIncludes = isClient
              ? [
                  ...(hasAppDir && optimizerActive
                    ? [
                        ...(optimizer.noDiscovery ? [] : APP_CLIENT_OPTIONAL_OPTIMIZE_DEPS_INCLUDE),
                        ...CLIENT_OPTIONAL_OPTIMIZE_DEPS_INCLUDE,
                      ]
                    : []),
                  // Only the generated private-next-instrumentation-client
                  // module, which the optimizer never crawls, imports a bare
                  // inject, so the first request would discover it late,
                  // re-optimize and reload.
                  ...(optimizer.noDiscovery
                    ? []
                    : nextConfig.instrumentationClientInject.filter(
                        (spec) => isPackageInjectSpecifier(spec) && !isExcludedShim(spec),
                      )),
                ]
              : !hasAppDir && hasCloudflarePlugin && hasPagesDir
                ? PAGES_CLOUDFLARE_WORKER_OPTIONAL_OPTIMIZE_DEPS_INCLUDE
                : [
                    ...(hostEntryIncludes ?? []),
                    ...(hasAppDir &&
                    name === "rsc" &&
                    hasCloudflarePlugin &&
                    optimizerActive &&
                    !optimizer.noDiscovery
                      ? APP_CLOUDFLARE_WORKER_OPTIONAL_OPTIMIZE_DEPS_INCLUDE
                      : []),
                  ];
            for (const id of optionalIncludes) {
              const depId = id.slice(id.lastIndexOf(">") + 1).trim();
              if (
                optimizer.include?.includes(id) ||
                optimizer.include?.includes(depId) ||
                optimizer.exclude?.some(
                  (excluded) => depId === excluded || depId.startsWith(`${excluded}/`),
                )
              ) {
                continue;
              }
              (optimizer.include ??= []).push(id);
              optionalWarnings.add(
                `Failed to resolve dependency: ${id}, present in ${name} 'optimizeDeps.include'`,
              );
              // Host-entry ids are collected unresolved. Discovery skips the
              // ones that resolve to non-JS files (a package's CSS, JSON or
              // WASM subpath), so Vite skipping them as includes stays quiet.
              if (hostEntryIncludes) {
                optionalWarnings.add(
                  `Cannot optimize dependency: ${id}, present in ${name} 'optimizeDeps.include'`,
                );
              }
            }
          }
          // Vite's resolved top-level fields are typed readonly, but the config
          // is mutable here and environment loggers delegate to this property.
          Object.assign(config, {
            logger: createOptionalOptimizeDepsLogger(config.logger, optionalWarnings),
          });
        }

        // Keep worker entries and code-split chunks in a distinct output
        // directory. This must run after Vite merges config hooks: output arrays
        // are concatenated during config merging, so returning a mapped array
        // from config() would retain the original unisolated outputs as well.
        // See createWorkerFileNames for the hash-only naming.
        if (config.worker?.rolldownOptions) {
          const workerFileNames = createWorkerFileNames(
            resolveAssetsDir(nextConfig.assetPrefix ?? ""),
            config.root,
          );
          const workerOutputs = config.worker.rolldownOptions.output;
          config.worker.rolldownOptions.output = Array.isArray(workerOutputs)
            ? (workerOutputs.length > 0 ? workerOutputs : [{}]).map((output) => ({
                ...output,
                ...workerFileNames,
              }))
            : { ...workerOutputs, ...workerFileNames };
        }

        // Provide the resolved config to the Sass-aware CSS Modules Loader so
        // it can call Vite's `preprocessCSS` when processing SCSS files
        // referenced by `composes: className from './file.module.scss'`.
        // Must be called early in `configResolved` before any CSS transform
        // work begins, but after the config is fully resolved so that Sass
        // preprocessor options and `css.modules` settings are in place.
        sassComposesLoader.setResolvedConfig(config);

        // Vite's alias plugin applies the first entry that matches next/image.
        // User aliases come ahead of vinext's shim, so a project can point
        // next/image at a wrapper that renders vinext/shims/image (#4262).
        // vinext's own entry has no customResolver.
        const nextImageAlias = config.resolve?.alias?.find(({ find }) =>
          aliasFindMatches(find, "next/image"),
        );
        nextImageAliasedByUser =
          nextImageAlias !== undefined &&
          (nextImageAlias.customResolver !== undefined ||
            toSlash(nextImageAlias.replacement) !== nextImageAliasTarget);

        if (config.command === "build" && hasAppDir && hasPagesDir) {
          const [appRoutes, pageRoutes, apiRoutes] = await Promise.all([
            appRouter(appDir, nextConfig?.pageExtensions, fileMatcher),
            pagesRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher),
            apiRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher),
          ]);
          validateHybridRouteConflicts(
            [...pageRoutes, ...apiRoutes].map((route) => ({
              ...route,
              sourcePath: path.relative(root, route.filePath),
            })),
            appRoutes
              .filter((route) => route.pagePath !== null || route.routePath !== null)
              .map((route) => ({
                ...route,
                sourcePath: path.relative(root, route.pagePath ?? route.routePath!),
              })),
          );
        }

        if (config.command === "build") {
          publicDirConflictOptions = {
            root: config.root,
            publicDir: config.publicDir === "" ? null : config.publicDir,
            assetsDir:
              config.environments?.client?.build?.assetsDir ??
              config.build?.assetsDir ??
              resolveAssetsDir(nextConfig.assetPrefix ?? ""),
          };
          assertNoPublicDirAssetConflict(publicDirConflictOptions);

          if (hasPagesDir) {
            const [pageRoutes, apiRoutes] = await Promise.all([
              pagesRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher),
              apiRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher),
            ]);
            assertNoPublicPageConflicts({
              publicDir: config.publicDir === "" ? null : config.publicDir,
              pagesDir,
              pageFiles: [
                ...[...pageRoutes, ...apiRoutes].map((route) => route.filePath),
                ...["_app", "_document", "_error"].flatMap(
                  (name) => findRouteFileWithExts(pagesDir, name, fileMatcher) ?? [],
                ),
              ],
              stripExtension: (file) => fileMatcher.stripExtension(file),
            });
          }
        }

        // When the user sets `ssr.external: true`, strip React entries from
        // `environments.ssr.resolve.noExternal`. @vitejs/plugin-rsc populates
        // this list via crawlFrameworkPkgs, but `noExternal` overrides
        // `external: true` for the listed packages. The result is that React
        // gets bundled by Vite's transform pipeline despite the user opting
        // for full externalization, producing a second React module record
        // alongside the Node-loaded one used by externalized callers (vinext's
        // runtime). 'use client' modules SSR'd through the bundled-React env
        // then crash with `Invalid hook call` / `useContext null`. Stripping
        // these entries forces the SSR env to load React via Node externals,
        // matching the renderer's React. See #1103.
        if (hasAppDir) {
          const ssrEnv = config.environments?.ssr;
          if (ssrEnv?.resolve?.external === true && Array.isArray(ssrEnv.resolve.noExternal)) {
            // Strip React entries that @vitejs/plugin-rsc auto-adds to
            // `environments.ssr.resolve.noExternal` via crawlFrameworkPkgs.
            // With `ssr.external: true`, the SSR env loads React via Node's
            // resolver, but `noExternal: ["react", ...]` overrides that for
            // the listed packages — Vite bundles React anyway, producing a
            // second module record alongside the Node-loaded one used by
            // externalized callers (vinext's runtime). 'use client' modules
            // SSR'd through that env then crash with `useContext null` /
            // `Invalid hook call`. Stripping these entries forces the SSR
            // env to load React via Node externals so the renderer and the
            // runtime share a single React. See #1103.
            ssrEnv.resolve.noExternal = ssrEnv.resolve.noExternal.filter(
              (entry) => typeof entry !== "string" || !SSR_EXTERNAL_REACT_ENTRIES.includes(entry),
            );
          }
        }

        // Detect double React plugin registration. When vinext auto-injects
        // @vitejs/plugin-react AND the user also registers it manually, the
        // React transform / refresh pipeline runs twice.
        if (reactPluginPromise) {
          // Assumes @vitejs/plugin-react top-level plugin names continue to use
          // the vite:react* prefix across supported versions.
          const reactRootPlugins = config.plugins.filter(
            (p: unknown) =>
              p &&
              typeof p === "object" &&
              "name" in p &&
              typeof p.name === "string" &&
              p.name.startsWith("vite:react"),
          );
          const counts = new Map<string, number>();
          for (const plugin of reactRootPlugins) {
            counts.set(plugin.name, (counts.get(plugin.name) ?? 0) + 1);
          }
          const hasDuplicateReactPlugin = [...counts.values()].some((count) => count > 1);
          if (hasDuplicateReactPlugin) {
            throw new Error(
              "[vinext] Duplicate @vitejs/plugin-react detected.\n" +
                "         vinext auto-registers @vitejs/plugin-react by default.\n" +
                "         Your config also registers it manually, which duplicates React transforms.\n\n" +
                "         Fix: remove the explicit react() call from your plugins array.\n" +
                "         Or: pass react: false to vinext() if you want to configure react() yourself.",
            );
          }
        }

        // Detect double RSC plugin registration. When vinext auto-injects
        // @vitejs/plugin-rsc AND the user also registers it manually, the
        // RSC transform pipeline runs twice — doubling build time.
        // Rather than trying to magically fix this at runtime, fail fast
        // with a clear error telling the user how to fix their config.
        if (rscPluginPromise) {
          // Count top-level RSC plugins (name === "rsc") — each call to
          // the rsc() factory produces exactly one plugin with this name.
          const rscRootPlugins = config.plugins.filter(
            (p: unknown) => p && typeof p === "object" && "name" in p && p.name === "rsc",
          );
          if (rscRootPlugins.length > 1) {
            throw new Error(
              "[vinext] Duplicate @vitejs/plugin-rsc detected.\n" +
                "         vinext auto-registers @vitejs/plugin-rsc when app/ is detected.\n" +
                "         Your config also registers it manually, which doubles build time.\n\n" +
                "         Fix: remove the explicit rsc() call from your plugins array.\n" +
                "         Or: pass rsc: false to vinext() if you want to configure rsc() yourself.",
            );
          }
        }

        // Fail the build when targeting Cloudflare Workers without the
        // cloudflare() plugin. Without it, wrangler's esbuild can't resolve
        // virtual:vinext-rsc-entry and produces a cryptic error. (#325)
        if (
          config.command === "build" &&
          !hasCloudflarePlugin &&
          !hasNitroPlugin &&
          hasWranglerConfig(root) &&
          !options.disableAppRouter
        ) {
          throw new Error(
            formatMissingCloudflarePluginError({
              isAppRouter: hasAppDir,
              configFile: config.configFile,
            }),
          );
        }

        // Warn early when the Wrangler compatibility_date predates WeakRef in
        // workerd. React's flight client needs it, so otherwise every App
        // Router request 500s with an opaque ReferenceError. (#1315)
        if (hasCloudflarePlugin && hasAppDir) {
          const compat = readWranglerCompatibility(root);
          const warning =
            compat && formatWeakRefCompatWarning(compat, findWranglerConfigFile(root));
          if (warning) config.logger.warn(warning);
        }

        // App Router needs cloudflare() to run the Worker in the "rsc"
        // environment. A bare cloudflare() creates its own environment named
        // after the Wrangler worker, so the RSC entry is bundled without
        // @vitejs/plugin-rsc and Rolldown fails much later on
        // `virtual:vite-rsc/encryption-key`. The plugin marks every Worker
        // environment it owns with its `cloudflare:*` builtins; if it owns
        // some but not "rsc", fail now with the exact fix. Skip when it owns
        // none we can see, so an unfamiliar plugin version is never blocked.
        if (
          config.command === "build" &&
          hasCloudflarePlugin &&
          hasAppDir &&
          !options.disableAppRouter
        ) {
          const workerEnvironments = Object.entries(config.environments)
            .filter(([, env]) => env.resolve?.builtins?.includes("cloudflare:workers"))
            .map(([name]) => name);
          if (workerEnvironments.length > 0 && !workerEnvironments.includes("rsc")) {
            throw new Error(
              formatCloudflareViteEnvironmentError({
                workerEnvironments,
                configFile: config.configFile,
              }),
            );
          }
        }
      },

      // Vite copies publicDir during its prepare-out-dir renderStart hook.
      // Re-check immediately beforehand so files generated during buildStart
      // cannot appear after configResolved and bypass the namespace guard.
      renderStart: {
        order: "pre",
        handler() {
          if (this.environment?.name !== "client" || !publicDirConflictOptions) return;
          assertNoPublicDirAssetConflict(publicDirConflictOptions);
        },
      },

      writeBundle: {
        sequential: true,
        order: "post",
        handler(outputOptions) {
          if (
            this.environment?.name !== "client" ||
            nextConfig.output !== "export" ||
            !nextConfig.basePath ||
            !copyPublicDirIntoStaticExportBasePath
          ) {
            return;
          }

          const envConfig = this.environment.config;
          const publicDir = envConfig.publicDir;
          if (!publicDir || !fs.existsSync(publicDir)) return;

          // Re-check immediately before the deferred copy, including files
          // generated after renderStart, so public assets cannot overwrite the
          // framework's reserved asset namespace.
          if (publicDirConflictOptions) {
            assertNoPublicDirAssetConflict(publicDirConflictOptions);
          }

          const buildRoot = envConfig.root ?? process.cwd();
          const clientOutDir = outputOptions.dir
            ? path.resolve(buildRoot, outputOptions.dir)
            : path.resolve(buildRoot, envConfig.build.outDir);
          const basePathDir = path.join(clientOutDir, nextConfig.basePath.slice(1));
          fs.mkdirSync(basePathDir, { recursive: true });
          fs.cpSync(publicDir, basePathDir, {
            recursive: true,
            dereference: true,
            force: true,
          });
        },
      },

      resolveId: {
        // Hook filter: only invoke JS for handled compatibility modules.
        // Matches "next/navigation", "next/router.js", "virtual:vinext-rsc-entry",
        // direct @vercel/og imports in metadata routes, \0-prefixed re-imports
        // from @vitejs/plugin-rsc, and the next/image alias target.
        filter: {
          id: new RegExp(
            `${/(?:next\/|vinext\/(?:shims\/|server\/(?:app-rsc-(?:combined-)?handler|app-router-entry|pages-router-entry))|virtual:vinext-|@vercel\/og(?:\.js)?$)/.source}|${nextImageAliasTargetRE.source}`,
          ),
        },
        handler(id, importer, options) {
          // Like Next.js's image-external, next/image in RSC exports the
          // server-safe getImageProps and only Image as a client reference.
          if (nextImageAliasTargetRE.test(id)) {
            return isReactServerEnvironment(this.environment) ? RESOLVED_NEXT_IMAGE_RSC : undefined;
          }
          // Strip \0 prefix if present — @vitejs/plugin-rsc's generated
          // browser entry imports our virtual module using the already-resolved
          // ID (with \0 prefix). We need to re-resolve it so the client
          // environment's import-analysis can find it.
          //
          // Normalize separators up front so the importer-relative virtual-entry
          // checks below only need the forward-slash form: on Windows a virtual
          // specifier resolved against an importer (e.g. Rolldown's fallback
          // joins the importer dir with a native `\`) arrives as
          // `E:\proj\virtual:vinext-rsc-entry`. toSlash is a no-op on POSIX.
          const cleanId = toSlash(id.startsWith(VIRTUAL_PREFIX) ? id.slice(1) : id);

          if (cleanId === "vinext/server/app-rsc-combined-handler") {
            if (
              _canExternalizeAppRscHandler &&
              this.environment?.name === "rsc" &&
              this.environment.config?.command === "serve"
            ) {
              return { id: _appRscCombinedHandlerPath, external: true };
            }
            return _appRscCombinedHandlerPath;
          }

          if (cleanId === "vinext/server/app-rsc-handler") {
            if (
              _canExternalizeAppRscHandler &&
              this.environment?.name === "rsc" &&
              this.environment.config?.command === "serve"
            ) {
              return { id: _appRscHandlerPath, external: true };
            }
            return _appRscHandlerPath;
          }

          if (isVercelOgImport(cleanId) && !isVinextOgShimImporter(importer)) {
            return resolveShimModulePath(_shimsDir, "og");
          }

          // The RSC next/image entry references Image as vinext/shims/image.
          // Elsewhere that is next/image, so the browser and SSR load one image
          // module. When the user's alias takes next/image, the explicit shim
          // import stays the shim: the alias target may be the importer itself.
          // next/image is the public facade over the shim (shims/next/image.ts),
          // so an unoptimized resolution to it continues to the shim the facade
          // re-exports; a dep optimizer pre-bundle of next/image is kept.
          if (
            cleanId === "vinext/shims/image" &&
            !isReactServerEnvironment(this.environment) &&
            !nextImageAliasedByUser
          ) {
            return this.resolve("next/image", importer, { skipSelf: true }).then(
              (resolvedNextImage) => {
                const resolvedFile = stripViteModuleQuery(toSlash(resolvedNextImage?.id ?? ""));
                if (!nextImageAliasTargetRE.test(resolvedFile.replace(/\.[cm]?[jt]sx?$/, ""))) {
                  return resolvedNextImage;
                }
                return this.resolve(resolveShimModulePath(_shimsDir, "image"), importer, {
                  ...options,
                  skipSelf: true,
                });
              },
            );
          }

          // Shim paths go through Vite's resolver so dev gives them the same
          // `?v=<browserHash>` it gives an installed vinext's runtime files and
          // their relative imports. A bare path would load a second instance.
          const vinextShimPrefix = "vinext/shims/";
          if (cleanId.startsWith(vinextShimPrefix)) {
            const shimPath = resolveShimModulePath(
              _shimsDir,
              stripJsExtension(stripViteModuleQuery(cleanId.slice(vinextShimPrefix.length))),
            );
            return this.resolve(shimPath, importer, { ...options, skipSelf: true });
          }

          // Router-selected Cloudflare Worker entry facade
          if (cleanId === VIRTUAL_WORKER_ENTRY) return RESOLVED_WORKER_ENTRY;
          if (
            selectedMultiStageOutput &&
            (cleanId === "vinext/server/app-router-entry" ||
              cleanId === "vinext/server/pages-router-entry")
          ) {
            return RESOLVED_WORKER_ENTRY;
          }
          if (cleanId.endsWith("/" + VIRTUAL_WORKER_ENTRY)) {
            return RESOLVED_WORKER_ENTRY;
          }
          if (cleanId === VIRTUAL_REQUEST_STAGE) return RESOLVED_REQUEST_STAGE;
          if (cleanId.endsWith("/" + VIRTUAL_REQUEST_STAGE)) {
            return RESOLVED_REQUEST_STAGE;
          }
          if (cleanId === VIRTUAL_RESPONSE_STAGE) return RESOLVED_RESPONSE_STAGE;
          if (cleanId.endsWith("/" + VIRTUAL_RESPONSE_STAGE)) {
            return RESOLVED_RESPONSE_STAGE;
          }

          // Pages Router virtual modules
          if (cleanId === VIRTUAL_SERVER_ENTRY) return RESOLVED_SERVER_ENTRY;
          if (cleanId === VIRTUAL_PAGES_REQUEST_ENTRY) return RESOLVED_PAGES_REQUEST_ENTRY;
          if (cleanId === VIRTUAL_PAGES_RESPONSE_ENTRY) return RESOLVED_PAGES_RESPONSE_ENTRY;
          if (cleanId === VIRTUAL_CLIENT_ENTRY) return RESOLVED_CLIENT_ENTRY;
          if (cleanId.endsWith("/" + VIRTUAL_SERVER_ENTRY)) {
            return RESOLVED_SERVER_ENTRY;
          }
          if (cleanId.endsWith("/" + VIRTUAL_PAGES_REQUEST_ENTRY)) {
            return RESOLVED_PAGES_REQUEST_ENTRY;
          }
          if (cleanId.endsWith("/" + VIRTUAL_PAGES_RESPONSE_ENTRY)) {
            return RESOLVED_PAGES_RESPONSE_ENTRY;
          }
          if (cleanId.endsWith("/" + VIRTUAL_CLIENT_ENTRY)) {
            return RESOLVED_CLIENT_ENTRY;
          }
          // App Router virtual modules
          if (cleanId === VIRTUAL_RSC_ENTRY) return RESOLVED_RSC_ENTRY;
          if (cleanId === VIRTUAL_CACHEABILITY_MANIFEST) {
            const isWorkerBuildEnvironment = hasAppDir
              ? this.environment?.name === "rsc"
              : this.environment !== undefined && isServerEnvironment(this.environment);
            if (isWorkerBuildEnvironment && this.environment.config?.command === "build") {
              return { id: VIRTUAL_CACHEABILITY_MANIFEST, external: true };
            }
            return RESOLVED_CACHEABILITY_MANIFEST;
          }
          if (cleanId === VIRTUAL_CACHEABILITY_REQUEST_PROJECTION) {
            if (
              hasAppDir &&
              this.environment?.name === "rsc" &&
              this.environment.config?.command === "build"
            ) {
              return { id: VIRTUAL_CACHEABILITY_REQUEST_PROJECTION, external: true };
            }
            return RESOLVED_CACHEABILITY_REQUEST_PROJECTION;
          }
          if (cleanId === VIRTUAL_PREGENERATED_CONCRETE_PATHS) {
            const isWorkerBuildEnvironment = hasAppDir
              ? this.environment?.name === "rsc"
              : this.environment !== undefined && isServerEnvironment(this.environment);
            if (isWorkerBuildEnvironment && this.environment.config?.command === "build") {
              return { id: VIRTUAL_PREGENERATED_CONCRETE_PATHS, external: true };
            }
            return RESOLVED_PREGENERATED_CONCRETE_PATHS;
          }
          if (cleanId === VIRTUAL_APP_REQUEST_ENTRY) return RESOLVED_APP_REQUEST_ENTRY;
          if (cleanId === VIRTUAL_APP_RESPONSE_ENTRY) return RESOLVED_APP_RESPONSE_ENTRY;
          if (cleanId === VIRTUAL_APP_SSR_ENTRY) return RESOLVED_APP_SSR_ENTRY;
          if (cleanId === VIRTUAL_APP_BROWSER_ENTRY) return RESOLVED_APP_BROWSER_ENTRY;
          if (cleanId === VIRTUAL_APP_ROUTE_MANIFEST) return RESOLVED_APP_ROUTE_MANIFEST;
          if (cleanId === VIRTUAL_APP_CAPABILITIES) return RESOLVED_APP_CAPABILITIES;
          if (cleanId === "next/root-params" || cleanId === "next/root-params.js") {
            return RESOLVED_ROOT_PARAMS;
          }
          if (
            cleanId === VIRTUAL_CACHE_ADAPTERS ||
            cleanId.endsWith("/" + VIRTUAL_CACHE_ADAPTERS)
          ) {
            return RESOLVED_CACHE_ADAPTERS;
          }
          if (
            cleanId === VIRTUAL_CDN_CACHE_ADAPTER ||
            cleanId.endsWith("/" + VIRTUAL_CDN_CACHE_ADAPTER)
          ) {
            return RESOLVED_CDN_CACHE_ADAPTER;
          }
          if (
            cleanId === VIRTUAL_IMAGE_ADAPTERS ||
            cleanId.endsWith("/" + VIRTUAL_IMAGE_ADAPTERS)
          ) {
            return RESOLVED_IMAGE_ADAPTERS;
          }
          if (cleanId.startsWith(VIRTUAL_GOOGLE_FONTS + "?")) {
            return RESOLVED_VIRTUAL_GOOGLE_FONTS + cleanId.slice(VIRTUAL_GOOGLE_FONTS.length);
          }
          if (cleanId.endsWith("/" + VIRTUAL_RSC_ENTRY)) {
            return RESOLVED_RSC_ENTRY;
          }
          if (cleanId.endsWith("/" + VIRTUAL_APP_REQUEST_ENTRY)) {
            return RESOLVED_APP_REQUEST_ENTRY;
          }
          if (cleanId.endsWith("/" + VIRTUAL_APP_RESPONSE_ENTRY)) {
            return RESOLVED_APP_RESPONSE_ENTRY;
          }
          if (cleanId.endsWith("/" + VIRTUAL_APP_SSR_ENTRY)) {
            return RESOLVED_APP_SSR_ENTRY;
          }
          if (cleanId.endsWith("/" + VIRTUAL_APP_BROWSER_ENTRY)) {
            return RESOLVED_APP_BROWSER_ENTRY;
          }
          if (cleanId.includes("/" + VIRTUAL_GOOGLE_FONTS + "?")) {
            const queryIndex = cleanId.indexOf(VIRTUAL_GOOGLE_FONTS + "?");
            return (
              RESOLVED_VIRTUAL_GOOGLE_FONTS +
              cleanId.slice(queryIndex + VIRTUAL_GOOGLE_FONTS.length)
            );
          }

          // Shims with react-server variants — resolve per-environment.
          // These are NOT in resolve.alias (Vite's alias plugin runs
          // before enforce:"pre" plugins and can't be overridden).
          // See https://github.com/cloudflare/vinext/issues/834
          const reactServerShim = _reactServerShims.get(cleanId);
          if (reactServerShim !== undefined) {
            // By the react-server layer, not the environment name: a
            // Pages-only Workers build names its server environment "rsc"
            // and renders Pages there (plugins/environment.ts).
            const facade = publicNextShimModule(reactServerShim);
            const shimName = isReactServerEnvironment(this.environment)
              ? `${facade}.react-server`
              : facade;
            return this.resolve(resolveShimModulePath(_shimsDir, shimName), importer, {
              ...options,
              skipSelf: true,
            });
          }
        },
      },

      load: {
        filter: { id: /virtual:vinext-/ },
        async handler(id) {
          if (id === RESOLVED_WORKER_ENTRY) {
            if (selectedMultiStageOutput?.type === "multi-stage") {
              return [
                `export { default } from ${JSON.stringify(selectedMultiStageOutput.entry)};`,
                `export * from ${JSON.stringify(selectedMultiStageOutput.entry)};`,
                "",
              ].join("\n");
            }
            const entry = hasAppDir
              ? "vinext/server/app-router-entry"
              : "vinext/server/pages-router-entry";
            if (!hasAppDir && hasNitroPlugin) {
              // Nitro's Node presets build request.url from the client's Host
              // header, so middleware gets the server's own origin.
              return [
                `import pagesWorker from ${JSON.stringify(entry)};`,
                `import { resolveSrvxMiddlewareOrigin } from ${JSON.stringify(SRVX_MIDDLEWARE_ORIGIN_ENTRY)};`,
                ...(nitroPublicFiles
                  ? [
                      `import { withNitroPagesPublicFiles } from ${JSON.stringify(NITRO_PUBLIC_FILES_ENTRY)};`,
                      "const worker = withNitroPagesPublicFiles(pagesWorker);",
                    ]
                  : ["const worker = pagesWorker;"]),
                // Seed the build's prerendered routes before the first
                // request, as `vinext start` does at startup (#3431).
                `import { withNitroPrerenderSeed } from ${JSON.stringify(NITRO_PRERENDER_SEED_ENTRY)};`,
                `import { seedMemoryCacheFromPrerender } from ${JSON.stringify(SEED_CACHE_ENTRY)};`,
                "export default withNitroPrerenderSeed({ fetch(request, env, ctx) {",
                "  return worker.fetch(request, env, {",
                "    ...ctx,",
                `    hostRuntime: ${JSON.stringify(nitroHostRuntime)},`,
                "    middlewareOrigin: resolveSrvxMiddlewareOrigin(request),",
                "  });",
                "} }, seedMemoryCacheFromPrerender);",
                // The build's prerender server (prod-server.ts) renders Pages
                // through the Node server entry's exports, not a fetch
                // handler. The response entry this worker already bundles
                // has them, and runs no middleware, as `next build`'s static
                // generation doesn't.
                'export * from "virtual:vinext-pages-response-entry";',
              ].join("\n");
            }
            return `export { default } from ${JSON.stringify(entry)};`;
          }
          if (id === RESOLVED_REQUEST_STAGE) {
            const entry = hasAppDir ? APP_REQUEST_STAGE_ENTRY : PAGES_REQUEST_STAGE_ENTRY;
            return `export { handleRequestStage, requestStagePrerenderSecret } from ${JSON.stringify(entry)};\n`;
          }
          if (id === RESOLVED_RESPONSE_STAGE) {
            const entry = hasAppDir ? APP_RESPONSE_STAGE_ENTRY : PAGES_RESPONSE_STAGE_ENTRY;
            return `export * from ${JSON.stringify(entry)};\n`;
          }
          // Pages Router virtual modules
          if (id === RESOLVED_SERVER_ENTRY) {
            recordServerEntryLoad(this.environment?.name, id);
            return await generateServerEntry(
              this.environment.config.publicDir === "" ? false : this.environment.config.publicDir,
            );
          }
          if (id === RESOLVED_PAGES_REQUEST_ENTRY) {
            recordServerEntryLoad(this.environment?.name, id);
            return await generatePagesRequestEntry(
              this.environment.config.publicDir === "" ? false : this.environment.config.publicDir,
            );
          }
          if (id === RESOLVED_PAGES_RESPONSE_ENTRY) {
            recordServerEntryLoad(this.environment?.name, id);
            return await generatePagesResponseEntry();
          }
          if (id === RESOLVED_CLIENT_ENTRY) {
            return await generateClientEntry();
          }
          if (id === RESOLVED_PAGES_CLIENT_ASSETS) {
            const metadata: {
              clientEntry: string;
              ssrManifest?: Record<string, string[]>;
              crossOrigin: "" | "anonymous" | "use-credentials";
            } = {
              clientEntry: DEV_PAGES_CLIENT_ENTRY,
              crossOrigin: nextConfig?.crossOrigin ?? "",
            };
            const ssrManifest: Record<string, string[]> = {};
            const appFilePath = findRouteFileWithExts(pagesDir, "_app", fileMatcher);
            const pagesRoutes = await pagesRouter(
              pagesDir,
              nextConfig?.pageExtensions,
              fileMatcher,
            );
            const moduleFilePaths = [
              ...(appFilePath ? [appFilePath] : []),
              ...pagesRoutes.map((route) => route.filePath),
            ];
            let dependencyStore = devPagesModuleDependencyStores.get(this.environment.name);
            if (!dependencyStore) {
              dependencyStore = new ModuleDependencyStore();
              devPagesModuleDependencyStores.set(this.environment.name, dependencyStore);
            }
            const getModuleDependencies = createDevPagesModuleDependencyReader(
              root,
              this.resolve.bind(this),
              dependencyStore,
            );
            for (const moduleFilePath of moduleFilePaths) {
              const stylesheetAssets = await collectDevPagesAppStylesheetAssets(
                moduleFilePath,
                getModuleDependencies,
              );
              if (stylesheetAssets.length > 0) {
                ssrManifest[toSlash(moduleFilePath)] = stylesheetAssets;
              }
            }
            if (Object.keys(ssrManifest).length > 0) metadata.ssrManifest = ssrManifest;
            return `export default ${JSON.stringify(metadata)};`;
          }
          // App Router virtual modules
          if (
            id === RESOLVED_CACHEABILITY_MANIFEST ||
            id === RESOLVED_CACHEABILITY_REQUEST_PROJECTION
          ) {
            return "export default null;";
          }
          if (id === RESOLVED_PREGENERATED_CONCRETE_PATHS) {
            return "export {};";
          }
          if (
            (id === RESOLVED_RSC_ENTRY ||
              id === RESOLVED_APP_REQUEST_ENTRY ||
              id === RESOLVED_APP_RESPONSE_ENTRY) &&
            hasAppDir
          ) {
            recordServerEntryLoad(this.environment?.name, id);
            const routes = await appRouter(appDir, nextConfig?.pageExtensions, fileMatcher);
            // Next.js 16.4.6 fails a non-leaf slot without a default only under
            // loose route matching; strict matching prunes those routes instead.
            if (nextConfig?.strictRouteMatching === false) {
              assertParallelRouteDefaults(routes, appDir, fileMatcher);
            }
            const metaRoutes = scanMetadataFiles(appDir, fileMatcher.extensions);
            const hasServerActions = await resolveHasServerActions(this.environment.config);
            const serverActionRuntimeMap = await resolveServerActionRuntimeMap(
              this.environment.config,
            );
            // Resolved right before code generation, so the dev fingerprint
            // describes the exact runtime-qualified imports baked into it.
            // An `.mdx` segment declares its runtime in ESM only the MDX parser
            // can tell apart from code fences, so its reader comes along.
            const routeRuntimes = resolveAppRouteBuildRuntimes(
              routes,
              pageExtensionsIncludeMdx(nextConfig?.pageExtensions ?? [])
                ? await loadMdxEsmReader(root)
                : null,
            );
            if (isServeCommand && id !== RESOLVED_APP_REQUEST_ENTRY) {
              devAppRouteRuntimeFingerprint = createAppRouteRuntimeFingerprint(
                routes,
                routeRuntimes,
              );
            }
            // Check for global-error.tsx at app root
            const globalErrorPath = findFileWithExts(appDir, "global-error", fileMatcher);
            // Check for global-not-found.tsx at app root (Next.js 16+ feature)
            // When present, this file replaces the root layout when serving a
            // route-miss 404. The file is responsible for emitting its own
            // <html> and <body> tags (similar to global-error.tsx).
            // See https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/global-not-found
            const globalNotFoundPath = nextConfig?.globalNotFound
              ? findFileWithExts(appDir, "global-not-found", fileMatcher)
              : null;
            const appNotFoundPath = findFileWithExts(appDir, "not-found", fileMatcher);
            // A route reveals app/layout, except in an app with no App page,
            // whose route miss still renders app/not-found in it.
            const appLayoutPath = findFileWithExts(appDir, "layout", fileMatcher);
            if (id !== RESOLVED_APP_REQUEST_ENTRY) {
              rscActionOwnerRoutes =
                this.environment.config.command === "build" && hasServerActions ? routes : null;
              rscActionOwnerSharedRoots = [
                globalErrorPath,
                globalNotFoundPath,
                // Without app/layout, every 404 without a matched route renders
                // app/not-found, which no route may list.
                appDirectoryNotFoundPath(routes, appNotFoundPath, appLayoutPath),
                // With app/layout, a route miss at any URL renders it and its
                // not-found, as Next.js's /_not-found entry does, so their
                // actions run there instead of being forwarded to a route.
                // With global-not-found, route misses render that instead.
                ...(nextConfig?.globalNotFound
                  ? []
                  : appLayoutRouteMissFiles(routes, { appLayoutPath, appNotFoundPath })),
              ].filter((path): path is string => path !== null);
              clientReferenceRoutes = this.environment.config.command === "build" ? routes : null;
              fontOwnerRoutes = routes;
              // With or without app/global-not-found: a route-miss 404 with
              // `globalNotFound` enabled renders it, or the default, alone.
              fontOwnerGlobalNotFoundFiles = [
                ...(globalNotFoundPath ? [globalNotFoundPath] : []),
                ...(globalErrorPath ? [globalErrorPath] : []),
              ];
              clientReferenceAlwaysRenderedFiles = [
                ...(globalErrorPath ? [globalErrorPath] : []),
                ...rootBoundaryFiles(routes),
              ];
              clientReferenceRoutelessFiles = [
                ...rootBoundaryRouteFiles(routes, appNotFoundPath, appLayoutPath),
                ...(globalNotFoundPath ? [globalNotFoundPath] : []),
              ];
            }
            const generateEntry =
              id === RESOLVED_APP_REQUEST_ENTRY
                ? generateAppRequestRscEntry
                : id === RESOLVED_APP_RESPONSE_ENTRY
                  ? generateAppResponseRscEntry
                  : generateRscEntry;
            return generateEntry(
              appDir,
              routes,
              middlewarePath,
              metaRoutes,
              globalErrorPath,
              nextConfig?.basePath,
              nextConfig?.trailingSlash,
              {
                redirects: nextConfig?.redirects,
                rewrites: nextConfig?.rewrites,
                headers: nextConfig?.headers,
                allowedOrigins: nextConfig?.serverActionsAllowedOrigins,
                allowedDevOrigins: nextConfig?.allowedDevOrigins,
                bodySizeLimit: nextConfig?.serverActionsBodySizeLimit,
                bodySizeLimitLabel: nextConfig?.serverActionsBodySizeLimitLabel,
                htmlLimitedBots: nextConfig?.htmlLimitedBots,
                clientTraceMetadata: nextConfig?.clientTraceMetadata,
                nodeOpenTelemetryLoader: registerNodeOpenTelemetryLoader,
                nodeServerBuild:
                  this.environment.config.command === "build" &&
                  !hasCloudflarePlugin &&
                  !hasNitroPlugin,
                assetPrefix: nextConfig?.assetPrefix,
                crossOrigin: nextConfig?.crossOrigin,
                skipProxyUrlNormalize: nextConfig?.skipProxyUrlNormalize,
                skipTrailingSlashRedirect: nextConfig?.skipTrailingSlashRedirect,
                expireTime: nextConfig?.expireTime,
                reactMaxHeadersLength: nextConfig?.reactMaxHeadersLength,
                cacheMaxMemorySize: nextConfig?.cacheMaxMemorySize,
                inlineCss: nextConfig?.inlineCss,
                globalNotFound: nextConfig?.globalNotFound,
                explicitParallelRouteChildren: nextConfig?.explicitParallelRouteChildren,
                cacheComponents: nextConfig?.cacheComponents,
                readMdxEsm:
                  !nextConfig?.cacheComponents &&
                  pageExtensionsIncludeMdx(nextConfig?.pageExtensions ?? [])
                    ? await loadMdxEsmReader(root)
                    : null,
                prefetchInlining: nextConfig?.prefetchInlining,
                hasServerActions,
                serverActionRuntimeMap,
                routeRuntimes,
                actionOwners: this.environment.config.command === "build" ? undefined : null,
                devFontOwners: this.environment.config.command !== "build",
                i18n: nextConfig?.i18n,
                imageConfig: {
                  deviceSizes: nextConfig?.images?.deviceSizes,
                  imageSizes: nextConfig?.images?.imageSizes,
                  qualities: nextConfig?.images?.qualities,
                  formats: nextConfig?.images?.formats,
                  remotePatterns: nextConfig?.images?.remotePatterns,
                  domains: nextConfig?.images?.domains,
                  maximumRedirects: nextConfig?.images?.maximumRedirects,
                  maximumDiskCacheSize: nextConfig?.images?.maximumDiskCacheSize,
                  localPatterns: nextConfig?.images?.localPatterns,
                  dangerouslyAllowSVG: nextConfig?.images?.dangerouslyAllowSVG,
                  dangerouslyAllowLocalIP: nextConfig?.images?.dangerouslyAllowLocalIP,
                  contentDispositionType: nextConfig?.images?.contentDispositionType,
                  contentSecurityPolicy: nextConfig?.images?.contentSecurityPolicy,
                  minimumCacheTTL: nextConfig?.images?.minimumCacheTTL,
                  maximumResponseBody: nextConfig?.images?.maximumResponseBody,
                },
                hasPagesDir,
                publicFiles:
                  isServeCommand && devPublicFileRoutes
                    ? [...devPublicFileRoutes].sort()
                    : scanPublicFileRoutes(
                        root,
                        this.environment.config.publicDir === ""
                          ? false
                          : this.environment.config.publicDir,
                      ),
                globalNotFoundPath,
                appNotFoundPath,
                appLayoutPath,
                // Dev-only, and never emitted into a client-environment copy.
                devForwardedMiddlewareContextKey:
                  isServeCommand && this.environment.config.consumer === "server"
                    ? devForwardedMiddlewareContextKey
                    : undefined,
              },
              instrumentationPath,
            );
          }
          if (id === RESOLVED_NEXT_IMAGE_RSC) {
            // Vite never pre-bundles virtual modules, so the "use client" image
            // shim keeps its directive even where the RSC optimizer runs with
            // discovery (Cloudflare dev). The bare vinext/shims/image import
            // gives plugin-rsc a package client reference, like vinext's other
            // client shims. Like shims/next/image.ts, it exports only
            // next/image's public names.
            return [
              `export { getImageProps } from "vinext/shims/image-props";`,
              `export { default } from "vinext/shims/image";`,
              "",
            ].join("\n");
          }
          if (id === RESOLVED_ROOT_PARAMS) {
            const routes = hasAppDir
              ? await appRouter(appDir, nextConfig?.pageExtensions, fileMatcher)
              : [];
            return generateRootParamsModule(routes.flatMap((route) => route.rootParamNames ?? []));
          }
          if (id === RESOLVED_CACHE_ADAPTERS) {
            return generateCacheAdaptersModule(
              options.cache,
              nextConfig?.cacheHandler
                ? {
                    path: toSlash(path.resolve(root, nextConfig.cacheHandler)),
                    maxMemoryCacheSize: nextConfig.cacheMaxMemorySize,
                    loadNatively:
                      isServeCommand && canLoadCacheHandlerNatively(nextConfig.cacheHandler),
                  }
                : undefined,
            );
          }
          if (id === RESOLVED_CDN_CACHE_ADAPTER) {
            return generateCdnCacheAdapterModule(options.cache);
          }
          if (id === RESOLVED_IMAGE_ADAPTERS) {
            return generateImageAdaptersModule(options.images);
          }
          if (id === RESOLVED_APP_SSR_ENTRY && hasAppDir) {
            recordServerEntryLoad(this.environment?.name, id);
            return generateSsrEntry(
              hasPagesDir,
              nitroPublicFiles ? NITRO_PUBLIC_FILES_ENTRY : null,
              hasNitroPlugin ? NITRO_PRERENDER_SEED_ENTRY : null,
            );
          }
          if (id === RESOLVED_APP_BROWSER_ENTRY && hasAppDir) {
            const graph = await appRouteGraph(appDir, nextConfig?.pageExtensions, fileMatcher);
            // In a hybrid build, the App browser entry also exposes the Pages
            // route manifest so a user who lands on an App page can still
            // see Pages ownership from a `<Link>` click.
            const pagesPrefetchRoutes = hasPagesDir
              ? (await pagesRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher)).map(
                  (route) => ({
                    canPrefetchLoadingShell: false as const,
                    isDynamic: route.isDynamic,
                    patternParts: [...route.patternParts],
                  }),
                )
              : [];
            // Routes are classified only for production builds, and Cache
            // Components segment config can't say whether a route renders
            // dynamically (see `rendersDynamically`).
            const classifyDynamicRoutes =
              this.environment.config.command === "build" && !nextConfig?.cacheComponents;
            // `unstable_instant` needs Cache Components.
            const classifyInstantRoutes =
              this.environment.config.command === "build" && nextConfig?.cacheComponents === true;
            const readMdxEsm =
              (classifyDynamicRoutes || classifyInstantRoutes) &&
              pageExtensionsIncludeMdx(nextConfig?.pageExtensions ?? [])
                ? await loadMdxEsmReader(root)
                : null;
            // Partial Prefetching and the prefetch hints read every segment's
            // config with Cache Components, dev included.
            const segmentPrefetchMdxEsm =
              readMdxEsm ??
              (nextConfig?.cacheComponents === true &&
              pageExtensionsIncludeMdx(nextConfig.pageExtensions ?? [])
                ? await loadMdxEsmReader(root)
                : null);
            return generateBrowserEntry(
              graph.routes,
              pagesPrefetchRoutes,
              nextConfig.rewrites,
              nextConfig.i18n,
              classifyDynamicRoutes
                ? {
                    route: (route) => isAppPageRouteRenderedDynamically(route, readMdxEsm),
                    intercept: (intercept, layoutPaths, slotDefaultPaths) =>
                      isAppInterceptRenderedDynamically(
                        intercept,
                        layoutPaths,
                        readMdxEsm,
                        slotDefaultPaths,
                      ),
                  }
                : undefined,
              classifyInstantRoutes
                ? {
                    route: (route) => readAppPageRouteInstantConfig(route, readMdxEsm),
                    intercept: (intercept, layoutPaths) =>
                      readAppInterceptInstantConfig(intercept, layoutPaths, readMdxEsm),
                  }
                : undefined,
              // Partial Prefetching needs Cache Components. Dev reads it too:
              // its navigations warn about full prefetches without it.
              nextConfig?.cacheComponents === true
                ? (route) =>
                    nextConfig.partialPrefetching ||
                    readAppPageRouteHasPartialPrefetching(route, segmentPrefetchMdxEsm)
                : undefined,
              // `prefetch = "force-disabled"` and `instant = false` need Cache
              // Components too.
              nextConfig?.cacheComponents === true
                ? {
                    route: (route) => readAppPageRoutePrefetchHints(route, segmentPrefetchMdxEsm),
                    intercept: (intercept, layoutPaths) =>
                      readAppInterceptPrefetchHints(intercept, layoutPaths, segmentPrefetchMdxEsm),
                  }
                : undefined,
            );
          }
          if (id === RESOLVED_APP_ROUTE_MANIFEST && hasAppDir) {
            const graph = await appRouteGraph(appDir, nextConfig?.pageExtensions, fileMatcher);
            return generateBrowserRouteManifestModule(graph.routeManifest);
          }
          if (id === RESOLVED_APP_CAPABILITIES && hasAppDir) {
            const hasServerActions = await resolveHasServerActions(this.environment.config);
            return `
export const hasServerActions = ${JSON.stringify(hasServerActions)};
export const loadServerActionClient = ${
              hasServerActions
                ? `() => import(${JSON.stringify(_appBrowserServerActionClientPath)})`
                : "null"
            };
`;
          }
          if (id.startsWith(RESOLVED_VIRTUAL_GOOGLE_FONTS + "?")) {
            return generateGoogleFontsVirtualModule(id, _fontGoogleShimPath);
          }
        },
      },
    },
    // `react-dom/server` in route handlers and server components — see
    // src/plugins/rsc-react-dom-server.ts.
    createRscReactDomServerPlugin({ isAppRouterEnabled: () => hasAppDir }),
    {
      // Workers render with React's edge Fizz build. React's exports map picks
      // it for `react-dom/server` and `react-dom/static` under the `workerd`
      // condition; resolve the .edge entries directly so the Worker does not
      // depend on the Cloudflare plugin's condition list. The RSC environment
      // is left to vinext:rsc-react-dom-server.
      name: "vinext:cloudflare-react-dom-edge",
      enforce: "pre",
      resolveId: {
        filter: { id: /^react-dom\/(?:server|static)$/ },
        handler(id, importer, options) {
          if (
            !hasCloudflarePlugin ||
            this.environment?.config.consumer !== "server" ||
            this.environment.name === "rsc"
          ) {
            return;
          }
          return this.resolve(`${id}.edge`, importer, { ...options, skipSelf: true });
        },
      },
    },
    {
      // On Node, `react-dom/server` resolves to React's Node Fizz build, which
      // schedules its work with setImmediate. plugin-rsc imports the edge build
      // of the Flight server by path, skipping React's exports map, and that
      // build schedules with setTimeout. Fizz could then retry a boundary
      // before the Flight server wrote the rest of it, and a client component
      // that builds itself from its children rendered only part of them
      // (#4770). Next.js pairs the two builds on both runtimes. Resolve the
      // Flight server to its Node build wherever react-dom's map picks the
      // Node build of the matching Fizz entry, in the SSR environment. Only
      // in the RSC environment, where plugin-rsc imports it: an edge import
      // in any other environment keeps the build it asks for. Only in builds:
      // in dev, vinext:app-ssr-edge-fizz pairs the edge builds instead.
      name: "vinext:react-server-dom-node",
      apply: "build",
      enforce: "pre",
      resolveId: {
        filter: { id: REACT_SERVER_DOM_EDGE_ENTRY },
        handler(id, importer, options) {
          if (hasCloudflarePlugin || this.environment?.name !== "rsc") return;
          const environment = this.environment;
          const nodeEntry = reactServerDomNodeEntry(id, (entry) =>
            fizzConditions(
              environment.getTopLevelConfig(),
              environment.config.resolve.conditions,
              entry,
            ),
          );
          if (!nodeEntry) return;
          return this.resolve(nodeEntry, importer, {
            ...options,
            skipSelf: true,
          });
        },
      },
    },
    // Flight's pingTask/enqueueFlush scheduling through vinext's hook, so a
    // stage runner drains it exactly (plugins/flight-scheduler.ts).
    createFlightSchedulerPlugin(),
    {
      // React's Node development build of the Flight server enables an
      // async_hooks hook when it is evaluated, and every promise and file
      // read of Vite's compile in the same process then goes through it. So
      // in dev plugin-rsc's edge Flight server stays, and the App Router's
      // SSR entry renders with React's edge Fizz build, which schedules its
      // work with setTimeout as that Flight server does (#4770). Cloudflare
      // already resolves both to their edge builds.
      name: "vinext:app-ssr-edge-fizz",
      apply: "serve",
      transform: {
        filter: {
          id: /\/server\/app-ssr-entry\.[cm]?[jt]s(?:\?|$)/,
          code: /["']react-dom\/(?:server|static)["']/,
        },
        handler(code) {
          if (hasCloudflarePlugin || this.environment?.name !== "ssr") return null;
          const output = new MagicString(code);
          for (const match of code.matchAll(/(["'])react-dom\/(server|static)\1/g)) {
            output.overwrite(
              match.index,
              match.index + match[0].length,
              `${match[1]}react-dom/${match[2]}.edge${match[1]}`,
            );
          }
          return { code: output.toString(), map: output.generateMap({ hires: "boundary" }) };
        },
      },
    },
    {
      name: "vinext:cloudflare-framework-tracing",
      transform: {
        filter: { id: /(?:app|pages)-router-entry\.[cm]?[jt]s(?:\?|$)/ },
        handler(code, id) {
          if (!hasCloudflarePlugin) return null;
          const cleanId = toSlash(stripViteModuleQuery(id));
          if (!WORKER_ROUTER_ENTRIES.has(cleanId)) return null;
          return {
            code: `import "vinext/internal/server/cloudflare-workers-tracing";\n${code}`,
            map: null,
          };
        },
      },
    },
    createLayoutOwnedGlobalCssPlugin(
      () => appDir,
      () => (hasPagesDir ? pagesDir : null),
      {
        getPageExtensions: () => nextConfig.pageExtensions,
        getMdxOptions: () => nextConfig.mdx,
      },
    ),
    // Like Turbopack, a Pages Router app without an `app` directory fails the
    // build when a module other than `pages/_app` imports first-party global
    // CSS (test/e2e/app-dir/scss/invalid-global).
    createPagesGlobalCssImportsPlugin({
      getRoot: () => root,
      isEnabled: () => hasPagesDir && !hasAppDir,
      getPagesRoots: async () =>
        new Set([...(await getPagesClientRoots())].map((filePath) => canonicalize(filePath))),
      getAppFile: () => {
        const appFile = findFileWithExts(pagesDir, "_app", fileMatcher);
        return appFile ? canonicalize(appFile) : null;
      },
    }),
    {
      name: "vinext:pages-client-assets-resolver",
      // The resolver and writer share a build-scoped destination registry.
      // Keep only these focused plugins shared across Vite environments.
      sharedDuringBuild: true,
      resolveId: {
        filter: { id: /virtual:vinext-pages-client-assets$/ },
        handler(id) {
          const cleanId = toSlash(id.startsWith(VIRTUAL_PREFIX) ? id.slice(1) : id);
          if (
            cleanId !== VIRTUAL_PAGES_CLIENT_ASSETS &&
            !cleanId.endsWith("/" + VIRTUAL_PAGES_CLIENT_ASSETS)
          ) {
            return;
          }
          if (this.environment?.config.command !== "build") {
            return RESOLVED_PAGES_CLIENT_ASSETS;
          }

          const buildRoot = this.environment.config.root ?? process.cwd();
          const environmentOutDir = path.resolve(buildRoot, this.environment.config.build.outDir);
          const sidecarDir = resolvePagesClientAssetsOutputDir(
            this.environment.name,
            environmentOutDir,
            resolveRscOutputDir(this.environment.getTopLevelConfig()),
          );
          // Output-root-relative path of this build environment's client assets module.
          outputRootExternals.setEnvironment(
            this.environment.name,
            new Map([
              [
                VIRTUAL_PAGES_CLIENT_ASSETS,
                path.relative(environmentOutDir, path.join(sidecarDir, PAGES_CLIENT_ASSETS_MODULE)),
              ],
            ]),
          );
          pagesClientAssetsOutputDirs.add(sidecarDir);
          return { id: VIRTUAL_PAGES_CLIENT_ASSETS, external: true };
        },
      },

      outputOptions(output) {
        const environment = this.environment;
        if (
          !selectedMultiStageOutput ||
          !environment ||
          !isMultiStageServerEnvironment(environment)
        ) {
          return;
        }
        const buildRoot = environment.config.root ?? process.cwd();
        const outputDir = path.resolve(buildRoot, output.dir ?? environment.config.build.outDir);
        pagesClientAssetsOutputDirs.add(
          resolvePagesClientAssetsOutputDir(
            environment.name,
            outputDir,
            resolveRscOutputDir(environment.getTopLevelConfig()),
          ),
        );
      },
    },
    // CSS url() asset parity with Next.js. Build-only: dev CSS is untouched.
    // Apply the transient marker in every environment so CSS Modules receives
    // identical source text and generates identical class names for server and
    // client builds. Restore it in every output so server-emitted CSS also keeps
    // distinct asset filenames and never exposes the private marker.
    {
      name: "vinext:css-url-assets-mark",
      enforce: "pre",
      apply: "build",

      transform: {
        filter: {
          id: /\.(?:css|scss|sass|less|styl|stylus)(?:\?|$)/i,
          code: "url(",
        },
        handler(code, id) {
          const marked = markCssUrlAssetReferences(code, id);
          if (marked === null) return null;
          // No source map: the marker is transient — it's stripped before final
          // output (generateBundle), so emitted CSS positions are unchanged, and
          // a map over the intermediate marked text carries no useful information.
          return { code: marked, map: null };
        },
      },
    },
    {
      name: "vinext:multi-stage-host-entry",

      transform: {
        // The adapter owns entry matching. Do not pre-filter by an import
        // spelling here: host entries may reach vinext through an alias or an
        // adapter-owned wrapper, and the callback receives both source and id
        // specifically so it can recognize those layouts.
        filter: { id: /virtual:|\.[cm]?[jt]sx?(?:\?|$)/ },
        handler(code, id) {
          const environment = this.environment;
          if (!isServeCommand && (!environment || !isMultiStageServerEnvironment(environment))) {
            return null;
          }
          const transformed = matchedMultiStageOutput?.transformHostEntry?.({ code, id });
          return transformed == null ? null : { code: transformed, map: null };
        },
      },
    },
    {
      name: "vinext:multi-stage-server-output",
      apply: "build",

      // Vite resolves build.ssr=true for every server environment. The App
      // Router's named `ssr` environment is still only its HTML renderer; it
      // must never receive deployable request/response stage entries.
      // Standalone `vite build --ssr` names its sole environment `ssr`.
      // Pages and adapter-owned server environments retain their own names.
      buildStart() {
        const entries = selectedMultiStageOutput?.entries;
        const environment = this.environment;
        if (!entries || !environment || !isMultiStageServerEnvironment(environment)) {
          return;
        }

        for (const [name, id] of [
          ["vinext-request-stage", entries.request],
          ["vinext-response-stage", entries.response],
        ] as const) {
          this.emitFile({ id, name, preserveSignature: "strict", type: "chunk" });
        }
      },

      outputOptions(output) {
        const environment = this.environment;
        if (
          !selectedMultiStageOutput ||
          !environment ||
          !isMultiStageServerEnvironment(environment)
        ) {
          return;
        }
        if (
          output.format !== undefined &&
          output.format !== "es" &&
          output.format !== "esm" &&
          output.format !== "module"
        ) {
          throw new Error(
            `[vinext] Multi-stage output requires an ES module format; ${JSON.stringify(output.format)} cannot represent independently deployable request and response entries.`,
          );
        }
        return {
          ...output,
          chunkFileNames: createMultiStageChunkFileNames(
            resolveAssetsDir(nextConfig.assetPrefix ?? ""),
            output.chunkFileNames,
          ),
          codeSplitting: createMultiStageCodeSplittingConfig(output.codeSplitting),
        };
      },
    },
    {
      name: "vinext:css-url-assets-defaults",
      apply: "build",

      configEnvironment(name, config) {
        if (name === "client") {
          const output = getBuildBundlerOptions(config.build)?.output;
          const fileNameDefaults = clientOutputFileNamesAssetsDir
            ? createClientOutputFileNameDefaults(output, clientOutputFileNamesAssetsDir)
            : null;
          if (clientOutputFileNamesAssetsDir) {
            const unsupported = findUnsupportedClientOutputFileNames(
              output,
              clientOutputFileNamesAssetsDir,
            );
            if (unsupported.length > 0) {
              console.warn(
                `[vinext] Client output file names should stay under "${clientOutputFileNamesAssetsDir}/", ` +
                  `include [hash], emit ".js" chunks and start asset basenames with "[name]." or ` +
                  `"[name]-" and end them with [extname] so asset URLs, immutable caching, content types, CSS url() assets and ` +
                  `script tags keep working: ` +
                  unsupported.join("; "),
              );
            }
          }
          return {
            build: {
              assetsInlineLimit: clientAssetsInlineLimit,
              ...(fileNameDefaults && Object.keys(fileNameDefaults).length > 0
                ? withBuildBundlerOptions({ output: fileNameDefaults })
                : {}),
            },
          };
        }
        const plainPagesSsrAssetsDir = name === "ssr" ? plainPagesSsrFileNamesAssetsDir : null;
        // Cloudflare Pages Router builds render in the worker environment, and
        // the asset URLs it renders must match the files the client build
        // writes. The Cloudflare plugin owns the worker's entry and chunk names,
        // so only asset names are aligned there.
        const isCloudflarePagesServer = hasCloudflarePlugin && !hasAppDir;
        if (
          !(hasAppDir && (name === "rsc" || name === "ssr")) &&
          !plainPagesSsrAssetsDir &&
          !isCloudflarePagesServer
        ) {
          return null;
        }
        const output = getBuildBundlerOptions(config.build)?.output;
        // Vite concatenates arrays returned from config hooks rather than
        // merging output entries by index, so an array-shaped user config
        // cannot be safely augmented here. Preserve it unchanged.
        if (Array.isArray(output)) return null;
        // Names added by later plugins' config hooks aren't seen here; such
        // setups should set matching file names on every environment.
        const ownFileNames = environmentFileNames[name] ?? {};
        const inheritsTopLevel = (key: "entryFileNames" | "chunkFileNames") =>
          ownFileNames[key] === undefined &&
          topLevelFileNames[key] !== undefined &&
          output?.[key] === topLevelFileNames[key];
        const clientAssetFileNames = environmentFileNames.client?.assetFileNames;
        const serverAssetFileNames =
          ownFileNames.assetFileNames === undefined && clientAssetFileNames !== undefined
            ? clientAssetFileNames
            : output?.assetFileNames === undefined
              ? createClientAssetFileNames(resolveAssetsDir(nextConfig.assetPrefix ?? ""))
              : undefined;
        if (isCloudflarePagesServer) {
          return serverAssetFileNames === undefined
            ? null
            : {
                build: withBuildBundlerOptions({
                  output: { assetFileNames: serverAssetFileNames },
                }),
              };
        }
        // Server chunk names are never public, so they keep `[name]`. Inherited
        // top-level names return to Vite's SSR defaults so fixed server entry
        // paths (dist/server/index.js, ssr/index.js) still exist.
        const serverChunkFileNames =
          output?.chunkFileNames === undefined || inheritsTopLevel("chunkFileNames")
            ? plainPagesSsrAssetsDir
              ? `${plainPagesSsrAssetsDir}/chunks/[name]-[hash].js`
              : output?.chunkFileNames === undefined
                ? undefined
                : `${config.build?.assetsDir ?? "assets"}/[name]-[hash].js`
            : undefined;
        const serverFileNameDefaults = {
          ...(serverAssetFileNames !== undefined ? { assetFileNames: serverAssetFileNames } : {}),
          ...(serverChunkFileNames !== undefined ? { chunkFileNames: serverChunkFileNames } : {}),
          ...(inheritsTopLevel("entryFileNames") ? { entryFileNames: "[name].js" } : {}),
        };
        if (Object.keys(serverFileNameDefaults).length === 0) return null;
        return {
          build: {
            ...withBuildBundlerOptions({
              output: serverFileNameDefaults,
            }),
          },
        };
      },
    },
    // The Cloudflare and Nitro plugins own their server entry names, except
    // the App Router's child `ssr` environment under Cloudflare: plugin-rsc
    // imports it from the Worker as a fixed `ssr/index.js`.
    createServerModuleScopePlugin({
      ownsFileNames: (name) =>
        !hasNitroPlugin &&
        (hasCloudflarePlugin ? hasAppDir && name === "ssr" : name === "rsc" || name === "ssr"),
      getModuleOutputDirs: () => pagesClientAssetsOutputDirs,
    }),
    {
      // Minify server-side build environments (rsc/ssr and the Cloudflare
      // worker env) by default. Vite only minifies the `client` environment
      // out of the box — `build.minify` defaults to `false` for every other
      // environment — so the deployed worker (dist/server/index.js) and the
      // SSR renderer (dist/server/ssr/index.js) ship full of readable
      // identifiers, comments, and whitespace. That bloats raw size (workerd
      // cold-start parse CPU) and gzip size (counted against the Cloudflare
      // Workers size limit).
      //
      // This is a TRUE DEFAULT that yields to user configuration, NOT a hard
      // override. `apply: "build"` already scopes it to production builds
      // (never dev/preview). We then read the *incoming* per-environment
      // config: Vite seeds each non-client environment's `build` from the
      // top-level `config.build` before running configEnvironment (see
      // getDefaultEnvironmentOptions), so `config.build?.minify` here reflects
      // any explicit setting from the user (top-level OR
      // `environments.<name>.build.minify`) or an earlier plugin (e.g.
      // @cloudflare/vite-plugin). If anyone already chose a value — including
      // `false` — we leave it alone; we only fill in the default when it is
      // still unset. `minify: true` lets the rolldown/oxc toolchain pick its
      // native minifier rather than pinning a specific one.
      name: "vinext:server-minify-defaults",
      apply: "build",

      configEnvironment(name, config) {
        // The client env is already minified by Vite's defaults.
        if (name === "client") return null;
        // Respect any explicit user/plugin minify choice (including `false`).
        if (config.build?.minify !== undefined) return null;
        return { build: { minify: true } };
      },
    },
    {
      // Vite pre-transforms static imports only in the client environment by
      // default (`preTransformRequests ?? consumer === "client"`). Without it,
      // the rsc/ssr module runners transform each import only when they
      // request it, serialising transform/evaluate round-trips on the first
      // request. The runners hoist and evaluate every static import anyway, so
      // this only moves transforms earlier. Same for the Node, Nitro and
      // Cloudflare (workerd) runners.
      //
      // A default that yields to user and plugin configuration. It runs as a
      // post `configEnvironment` hook so values returned by later `config`
      // hooks are visible: Vite seeds each environment's `dev` from top-level
      // `dev` and merges `environments.<name>.dev` before this hook. Top-level
      // `server.preTransformRequests` is only Vite's fallback, so it is read
      // from the final config. Only the App Router: a Pages-only Workers build
      // also names its server environment "rsc".
      name: "vinext:server-pretransform-defaults",
      apply: "serve",
      enforce: "post",

      config: {
        order: "post",
        handler(config) {
          serverPreTransformRequests = config.server?.preTransformRequests;
        },
      },

      configEnvironment: {
        order: "post",
        handler(name, config) {
          if (!hasAppDir || (name !== "rsc" && name !== "ssr")) return null;
          if (config.dev?.preTransformRequests !== undefined) return null;
          if (serverPreTransformRequests !== undefined) return null;
          return { dev: { preTransformRequests: true } };
        },
      },
    },
    // Builds on #4610: next/head renders nothing in the App Router, and
    // Next.js also warns once when a Server Component imports it
    // (next-flight-loader/index.ts). Only the App Router compiles modules in
    // the rsc environment; a Pages-only Workers build also names its server
    // environment "rsc", so it is skipped there.
    {
      name: "vinext:next-head-in-server-component",
      transform: {
        filter: { id: { exclude: /\/node_modules\// }, code: /["']next\/head(?:\.js)?["']/ },
        handler(code) {
          if (_warnedNextHeadInServerComponent || !hasAppDir) return;
          if (this.environment?.name !== "rsc") return;
          if (USE_CLIENT_DIRECTIVE_RE.test(code)) return;
          if (!NEXT_HEAD_IMPORT_RE.test(code)) return;
          _warnedNextHeadInServerComponent = true;
          console.warn(NEXT_HEAD_IN_SERVER_COMPONENT_WARNING);
        },
      },
    },
    {
      // Emit the Cloudflare Worker build's Vite manifest
      // (`<serverDir>/.vite/manifest.json`). `vinext-cloudflare deploy
      // --warm-cache` walks it to check the Worker statically imports the
      // cacheability manifest, and `resolveBuiltRscEntryPath` uses it to find
      // the App handler when a custom Worker entry owns index.js.
      // @cloudflare/vite-plugin 1.x and the 2.0 betas enabled it for the entry
      // Worker; 2.0 (from rc.9) no longer does, so vinext sets it itself. Only the
      // Worker environment gets it: `rsc` for the App Router, the Worker
      // environment the Cloudflare plugin names for the Pages Router. An
      // explicit user or plugin choice is kept.
      name: "vinext:cloudflare-worker-manifest",
      apply: "build",

      configEnvironment(name, config) {
        if (!hasCloudflarePlugin) return null;
        if (name === "client" || config.consumer === "client") return null;
        if (hasAppDir && name !== "rsc") return null;
        if (config.build?.manifest !== undefined) return null;
        return { build: { manifest: true } };
      },
    },
    {
      name: "vinext:server-conditions",
      enforce: "post",

      configEnvironment(name, config) {
        if (name !== "rsc" && name !== "ssr") return null;

        // Vinext's RSC and SSR environments render Next.js server code, so
        // selecting a package's browser export here diverges from Next.js and
        // can execute a client-only implementation during SSR. Preserve every
        // host-specific condition, but let ESM imports fall through to their
        // `import` export instead of `browser`.
        if (config.resolve?.conditions?.includes("browser")) {
          config.resolve.conditions = config.resolve.conditions.filter(
            (condition) => condition !== "browser",
          );
        }
        const optimizerConditions = config.optimizeDeps?.rolldownOptions?.resolve?.conditionNames;
        if (optimizerConditions?.includes("browser")) {
          config.optimizeDeps!.rolldownOptions!.resolve!.conditionNames =
            optimizerConditions.filter((condition) => condition !== "browser");
        }
        return null;
      },
    },
    {
      // cloudflare/vinext#4302. With Cache Components, Next.js resolves the
      // `next-js` export condition in its server and browser bundles
      // (webpack-config.ts `conditionNames`; next-core next_server/context.rs
      // and next_client/context.rs `custom_conditions`), so packages such as
      // next-sanity ship builds that call Next.js APIs like `cacheTag()`.
      name: "vinext:next-js-condition",
      enforce: "post",

      // Runs after every other plugin's environment config, so it extends the
      // conditions they set and only seeds Vite's defaults when none are set.
      configEnvironment: {
        order: "post",
        handler(name, config, env) {
          if (
            !nextConfig?.cacheComponents ||
            (name !== "rsc" && name !== "ssr" && name !== "client")
          ) {
            return null;
          }
          const optimizerResolve = config.optimizeDeps?.rolldownOptions?.resolve;
          const consumer = config.consumer ?? (name === "client" ? "client" : "server");
          const conditions =
            config.resolve?.conditions ??
            (consumer === "client" || env.isSsrTargetWebworker
              ? defaultClientConditions
              : defaultServerConditions);
          config.resolve ??= {};
          config.resolve.conditions = conditions.includes("next-js")
            ? [...conditions]
            : [...conditions, "next-js"];
          // The dependency optimizer resolves package-internal imports such as
          // `#imports` with Rolldown's own conditions, so a pre-bundled package
          // would otherwise mix its `next-js` entry with generic internals.
          if (optimizerResolve?.conditionNames) {
            if (!optimizerResolve.conditionNames.includes("next-js")) {
              optimizerResolve.conditionNames = [...optimizerResolve.conditionNames, "next-js"];
            }
          } else {
            // Without a list, Rolldown also matches `module`, except on the
            // `neutral` platform. A list keeps only the platform's condition and
            // `import`, `require` and `default`, so seed it with `module`. Vite
            // copies the deprecated `esbuildOptions` conditions and platform here
            // only while they are unset, so keep them when an app sets them.
            const platform =
              config.optimizeDeps?.rolldownOptions?.platform ??
              config.optimizeDeps?.esbuildOptions?.platform;
            const conditionNames =
              config.optimizeDeps?.esbuildOptions?.conditions ??
              (platform === "neutral" ? [] : ["module"]);
            config.optimizeDeps ??= {};
            config.optimizeDeps.rolldownOptions ??= {};
            config.optimizeDeps.rolldownOptions.resolve ??= {};
            config.optimizeDeps.rolldownOptions.resolve.conditionNames = conditionNames.includes(
              "next-js",
            )
              ? [...conditionNames]
              : [...conditionNames, "next-js"];
          }
          return null;
        },
      },
    },
    {
      // Strict App Router route matching fails the build on an invalid route
      // structure, as Next.js's entry discovery does (build/entries.ts), with
      // the opt-out warning while strict matching is the default.
      name: "vinext:strict-route-matching",
      apply: "build",
      buildStart() {
        if (!hasAppDir || !nextConfig.strictRouteMatching) return;
        if (this.environment && this.environment.name !== "rsc") return;
        const error = combineStrictRouteMatchingErrors(
          findStrictRouteMatchingErrors({ appDir, root, matcher: fileMatcher }),
        );
        if (!error) return;
        warnStrictRouteMatchingDefaultOnce();
        // Printed unindented, as `next build` prints it: Vite's CLI indents
        // the error a plugin throws (build/build-error-report.ts).
        throw reportNextBuildError(error);
      },
    },
    {
      // A static metadata image (favicon, icon, Open Graph image...) that
      // doesn't decode fails the build, as Turbopack's image processing does
      // for `next build` (server/metadata-route-build-data.ts).
      name: "vinext:metadata-image-check",
      apply: "build",
      buildStart() {
        if (!hasAppDir) return;
        if (this.environment && this.environment.name !== "rsc") return;
        const error = findMetadataImageProcessingError(
          scanMetadataFiles(appDir, fileMatcher.extensions),
          root,
        );
        if (error) throw reportNextBuildError(error);
      },
    },
    {
      // A project that declares `"type": "commonjs"` makes Node read every
      // `.js` the server build writes as CommonJS, so the generated ESM
      // (Server Actions entry included) fails to load (#4565). Next.js gives
      // its generated actions entry an `.mjs` extension (vercel/next.js#101164);
      // vinext scopes its whole server output as ESM instead.
      name: "vinext:server-output-module-scope",
      apply: "build",
      generateBundle() {
        if (hasCloudflarePlugin || hasNitroPlugin) return;
        if (!this.environment || !isServerEnvironment(this.environment)) return;
        if (readPackageJsonType(root) !== "commonjs") return;
        this.emitFile({
          type: "asset",
          fileName: "package.json",
          source: `${JSON.stringify({ type: "module" })}\n`,
        });
      },
    },
    createOutputRootExternalsPlugin(outputRootExternals),
    {
      name: "vinext:cacheability-manifest-asset",
      apply: "build",

      generateBundle() {
        const isWorkerBuildEnvironment = hasAppDir
          ? this.environment?.name === "rsc"
          : this.environment !== undefined && isServerEnvironment(this.environment);
        if (!isWorkerBuildEnvironment) return;
        this.emitFile({
          type: "asset",
          fileName: CACHEABILITY_MANIFEST_MODULE,
          source: "export default null;\n",
        });
        if (hasAppDir) {
          this.emitFile({
            type: "asset",
            fileName: CACHEABILITY_REQUEST_PROJECTION_MODULE,
            source: "export default null;\n",
          });
          this.emitFile({
            type: "asset",
            fileName: PREGENERATED_CONCRETE_PATHS_MODULE,
            source:
              "delete globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS;\ndelete globalThis.__VINEXT_PRERENDERED_APP_ROUTES;\n",
          });
        }
      },
    },
    {
      name: "vinext:build-values-module",
      apply: "build",

      renderChunk(code, chunk) {
        if (!this.environment || !isServerEnvironment(this.environment)) return null;
        const result = importBuildValues(code, chunk.fileName);
        if (result) environmentsImportingBuildValues.add(this.environment);
        return result;
      },

      generateBundle() {
        if (!this.environment || !environmentsImportingBuildValues.delete(this.environment)) {
          return;
        }
        this.emitFile({
          type: "asset",
          fileName: BUILD_VALUES_MODULE,
          source: buildValuesModuleSource(getPerBuildServerValues()),
        });
      },
    },
    {
      name: "vinext:css-url-assets-restore",
      enforce: "post",
      apply: "build",

      generateBundle(_options, bundle) {
        restoreDedupedCssAssetReferences(bundle, (asset) => {
          this.emitFile({ type: "asset", fileName: asset.fileName, source: asset.source });
        });
      },
    },
    {
      name: "vinext:client-entry-manifest",
      apply: "build",

      // After vite:css-post, which removes chunks that hold only CSS and moves
      // their stylesheets to the chunks that imported them.
      generateBundle: {
        order: "post",
        handler(_options, bundle) {
          if (this.environment?.name !== "client") return;

          const manifest: ClientEntryManifest = {};
          // The server versions the chunk URLs it names with the same id
          // vinext:deployment-id-chunk-imports gave the imports (#3437).
          if (nextConfig?.deploymentId) manifest.deploymentId = nextConfig.deploymentId;
          const appBrowserRuntimeModule = toSlash(resolveRuntimeEntryModule("app-browser-entry"));
          for (const chunk of Object.values(bundle)) {
            if (chunk.type !== "chunk") continue;

            if (
              chunk.isDynamicEntry &&
              isVirtualEntryFacade(chunk.facadeModuleId, VIRTUAL_APP_ROUTE_MANIFEST)
            ) {
              manifest.appRouteManifest = chunk.fileName;
            }
            if (chunk.moduleIds.some((id) => toSlash(id) === appBrowserRuntimeModule)) {
              manifest.appBrowserRuntime = chunk.fileName;
            }
            if (!chunk.isEntry) continue;

            if (isVirtualEntryFacade(chunk.facadeModuleId, VIRTUAL_CLIENT_ENTRY)) {
              manifest.pagesClientEntry = chunk.fileName;
            } else if (isVirtualEntryFacade(chunk.facadeModuleId, VIRTUAL_APP_BROWSER_ENTRY)) {
              manifest.appBrowserEntry = chunk.fileName;
            }
          }
          if (clientReferenceModules) {
            const appBrowserEntry = manifest.appBrowserEntry
              ? bundle[manifest.appBrowserEntry]
              : undefined;
            manifest.appClientReferenceChunks = collectClientReferenceChunks(
              bundle,
              clientReferenceModules,
              appBrowserEntry?.type === "chunk" ? appBrowserEntry : undefined,
              this.environment.config.build.modulePreload,
            );
            const sources = collectClientReferenceSources(
              bundle,
              (moduleId) => this.getModuleInfo(moduleId)?.importedIds,
              // Vite keys its build manifest by the resolved root.
              this.environment.config.root,
            );
            if (sources) {
              this.emitFile({
                type: "asset",
                fileName: VINEXT_CLIENT_REFERENCE_SOURCES,
                source: JSON.stringify(sources, null, 2) + "\n",
              });
            }
          }

          if (!manifest.pagesClientEntry && !manifest.appBrowserEntry) return;

          this.emitFile({
            type: "asset",
            fileName: VINEXT_CLIENT_ENTRY_MANIFEST,
            source: JSON.stringify(manifest, null, 2) + "\n",
          });
        },
      },
    },
    createClientCompileHintsPlugin(
      (id) =>
        isVirtualEntryFacade(id, VIRTUAL_APP_BROWSER_ENTRY) ||
        isVirtualEntryFacade(id, VIRTUAL_CLIENT_ENTRY),
    ),
    createSassTildeCssImportPlugin(),
    // After the tilde rewrite, so the targets it checks are the final ones.
    createSassCssImportResolutionPlugin(),
    // Stub node:async_hooks in client builds — see src/plugins/async-hooks-stub.ts
    asyncHooksStubPlugin,
    // Mark ESM required from dev-transformed CJS as `__esModule`, like the
    // production bundle — see src/plugins/cjs-interop-esmodule.ts
    createCjsInteropEsModulePlugin(),
    // Read the default of a CommonJS module that says `__esModule` the way
    // Turbopack does — see src/plugins/cjs-default-import-interop.ts
    createCjsDefaultImportInteropPlugin(),
    // Warn once that the Edge Runtime is deprecated when a route declares it,
    // as Next.js does — see src/plugins/edge-runtime-deprecation.ts
    createEdgeRuntimeDeprecationPlugin((filePath) => {
      const file = toSlash(filePath);
      // Module ids are real paths; the configured directories may not be.
      const inside = (dir: string) =>
        isPathInside(toSlash(dir), file) ||
        isPathInside(toSlash(tryRealpathSync(dir) ?? dir), file);
      const isMiddleware =
        middlewarePath !== null &&
        [middlewarePath, tryRealpathSync(middlewarePath) ?? middlewarePath].some(
          (candidate) => toSlash(candidate) === file,
        );
      // Proxy always runs on Node.js; Next.js rejects a runtime config there.
      if (isMiddleware) return path.basename(file).startsWith("proxy.") ? null : "pages";
      if (hasPagesDir && inside(pagesDir) && fileMatcher.isPageFile(file)) return "pages";
      if (
        hasAppDir &&
        inside(appDir) &&
        (fileMatcher.isAppRouterPage(file) ||
          fileMatcher.isAppRouterRoute(file) ||
          fileMatcher.isAppLayoutFile(file))
      ) {
        return "app";
      }
      return null;
    }),
    // Resolve packages imported only by Edge-runtime code with the Edge
    // runtime's conditions — see src/plugins/edge-runtime-conditions.ts
    createEdgeRuntimeConditionsPlugin(() =>
      root
        ? {
            root,
            appDir: hasAppDir ? appDir : null,
            pagesDir: hasPagesDir ? pagesDir : null,
            middlewarePath,
            instrumentationPath: projectInstrumentationPath ?? instrumentationPath,
            extensionRegex: fileMatcher.extensionRegex,
          }
        : null,
    ),
    createInstrumentationClientTransformPlugin(
      () => instrumentationClientPath,
      () => nextConfig.instrumentationClientRouteManifest,
    ),
    createInstrumentationServerTransformPlugin(
      () => projectInstrumentationPath,
      () => nextConfig.instrumentationServerValueInjections,
    ),
    createNextIntlCatalogPlugin(
      () => root,
      () => nextConfig.nextIntlCatalogLoader,
    ),
    webpackLoadersPlugin,
    {
      name: "vinext:injected-instrumentation",
      enforce: "pre",
      resolveId: {
        filter: { id: /^virtual:vinext-injected-instrumentation$/ },
        handler(id) {
          if (id !== VIRTUAL_INJECTED_INSTRUMENTATION) return null;
          return injectedInstrumentationModule !== null ? RESOLVED_INJECTED_INSTRUMENTATION : null;
        },
      },
      load: {
        filter: { id: /virtual:vinext-injected-instrumentation\.mjs$/ },
        handler(id) {
          if (id !== RESOLVED_INJECTED_INSTRUMENTATION) return null;
          return injectedInstrumentationModule;
        },
      },
    },
    {
      name: "vinext:instrumentation-client-inject",
      enforce: "pre",

      resolveId: {
        filter: { id: /^private-next-instrumentation-client$/ },
        handler(id) {
          if (id !== VIRTUAL_INSTRUMENTATION_CLIENT) return null;
          return clientInjectModule !== null ? RESOLVED_INSTRUMENTATION_CLIENT : null;
        },
      },

      load: {
        filter: { id: /private-next-instrumentation-client\.mjs$/ },
        handler(id) {
          if (id !== RESOLVED_INSTRUMENTATION_CLIENT) return null;
          return clientInjectModule;
        },
      },
    },
    // Dedup client references from RSC proxy modules — see src/plugins/client-reference-dedup.ts
    ...(options.experimental?.clientReferenceDedup ? [clientReferenceDedupPlugin()] : []),
    // `vinext:config` creates the lazy MDX delegate during its config hook.
    // Forward the delegate's config hook afterward while keeping the MDX
    // transform itself before React in the transform pipeline.
    mdxConfigProxyPlugin,
    createCssModuleImportCompatibilityPlugin({ compiledMdx: true }),
    // Shim React canary/experimental APIs (ViewTransition, addTransitionType)
    // that exist in Next.js's bundled React canary but not in a React that
    // predates them (React 19.2 exports both).
    // Provides graceful no-op fallbacks so projects using these APIs degrade
    // instead of crashing with "does not provide an export named 'ViewTransition'".
    {
      name: "vinext:react-canary",
      enforce: "pre",

      resolveId: {
        filter: { id: /^virtual:vinext-react-canary$/ },
        handler(id) {
          if (id === "virtual:vinext-react-canary") return "\0virtual:vinext-react-canary";
        },
      },

      load: {
        // oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
        filter: { id: /^\u0000virtual:vinext-react-canary$/ },
        handler(id) {
          if (id === "\0virtual:vinext-react-canary") {
            return [
              `export * from "react";`,
              `export { default } from "react";`,
              `import * as _React from "react";`,
              `export const ViewTransition = _React.ViewTransition || function ViewTransition({ children }) { return children; };`,
              `export const addTransitionType = _React.addTransitionType || function addTransitionType() {};`,
            ].join("\n");
          }
        },
      },

      transform: {
        filter: {
          id: {
            // Includes an Edge route's own module copy (cloudflare/vinext#2935).
            include: APP_ROUTE_SCRIPT_MODULE_ID_RE,
            exclude: [/node_modules/, VIRTUAL_MODULE_ID_RE],
          },
          code: /import\s*\{[^}]*(ViewTransition|addTransitionType)[^}]*\}\s*from\s*['"]react['"]/,
        },
        handler(code) {
          // A React that exports both APIs needs no shim. The rewrite would only
          // cost exports: in dev, Vite cannot interop the shim's
          // `export * from "react"` against React's CommonJS build on the
          // server, so `Suspense` imported beside `ViewTransition` was undefined.
          // The RSC environment resolves React's `react-server` entry, which has
          // `ViewTransition` but no `addTransitionType`: keep the shim for the
          // names this module imports that its React lacks.
          const condition = this.environment.config.resolve.conditions.includes("react-server")
            ? "react-server"
            : "default";
          let exported = projectReactViewTransitionExports.get(condition);
          if (!exported) {
            exported = reactViewTransitionExports(root, condition);
            projectReactViewTransitionExports.set(condition, exported);
          }
          const requested = new Set<ViewTransitionApiName>();
          for (const match of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]react['"]/g)) {
            if (/\bViewTransition\b/.test(match[1])) requested.add("ViewTransition");
            if (/\baddTransitionType\b/.test(match[1])) requested.add("addTransitionType");
          }
          if ([...requested].every((name) => exported.has(name))) return null;
          // Rewrite all `from "react"` / `from 'react'` to use the canary shim.
          // This is safe because the virtual module re-exports everything from
          // react, so non-canary imports continue to work.
          const result = code.replace(
            /from\s*['"]react['"]/g,
            'from "virtual:vinext-react-canary"',
          );
          return { code: result, map: null };
        },
      },
    },
    {
      name: "vinext:pages-router",

      // Keep the generated Pages asset manifest fresh while allowing Vite and
      // @vitejs/plugin-react to handle normal module updates. Next.js preserves
      // browser state for Pages Router Fast Refresh, including edits to _app.
      hotUpdate: {
        order: "post",
        handler(options: HotUpdateOptions) {
          if (!hasPagesDir) return;
          const isPagesAppFile = (filePath: string): boolean => {
            const relativePath = path.relative(pagesDir, filePath);
            return (
              !relativePath.includes("/") &&
              relativePath.startsWith("_app.") &&
              fileMatcher.extensionRegex.test(filePath)
            );
          };
          const isPotentialPagesAssetGraphScript = (filePath: string): boolean => {
            const cleanPath = stripViteModuleQuery(filePath);
            if (!path.isAbsolute(cleanPath)) return false;
            if (!isScriptModuleId(cleanPath) || cleanPath.endsWith(".d.ts")) return false;
            const relativeRootPath = path.relative(root, cleanPath);
            if (relativeRootPath.startsWith("..") || path.isAbsolute(relativeRootPath))
              return false;
            if (
              relativeRootPath.includes("/node_modules/") ||
              relativeRootPath.startsWith("node_modules/")
            ) {
              return false;
            }
            const relativeAppPath = path.relative(appDir, cleanPath);
            return relativeAppPath.startsWith("..") || path.isAbsolute(relativeAppPath);
          };
          const pagesAppChanged = isPagesAppFile(options.file);
          const pagesAssetGraphScriptChanged = isPotentialPagesAssetGraphScript(options.file);
          const pagesAssetGraphChanged =
            pagesAppChanged ||
            STYLESHEET_FILE_RE.test(options.file) ||
            pagesAssetGraphScriptChanged;
          if (pagesAssetGraphChanged) {
            for (const env of Object.values(options.server.environments)) {
              const mod = env.moduleGraph.getModuleById(RESOLVED_PAGES_CLIENT_ASSETS);
              if (mod) env.moduleGraph.invalidateModule(mod);
            }
          }
          if (this.environment?.name === "ssr" && pagesAssetGraphScriptChanged) {
            for (const mod of options.modules) {
              this.environment.moduleGraph.invalidateModule(
                mod,
                new Set(),
                options.timestamp,
                true,
              );
            }
            return [];
          }
        },
      },

      configureServer(server: ViteDevServer) {
        // Like `next dev`, the dev server logs uncaught errors from app code
        // and keeps serving. See socket-error-backstop.ts.
        installSocketErrorBackstop({ runningServer: true });
        // Dev validates a Cache Components page's shell after it renders, as
        // `next dev` does, and the overlay shows what it finds. A server
        // environment that runs apart from this process (workerd) sends its
        // results over its own HMR channel.
        installDevShellValidationChannel(
          server.ws,
          Object.values(server.environments)
            .filter((environment) => environment.config.consumer === "server")
            .map((environment) => environment.hot),
        );
        // Dependency lists from a previous server may have been resolved with
        // other config, such as next.config aliases.
        devPagesModuleDependencyStores.clear();

        const devBuildId = nextConfig?.buildId ?? process.env.__VINEXT_BUILD_ID ?? "development";

        server.middlewares.use((req, _res, next) => {
          req.__vinextOriginalEncodedUrl ??= req.url;
          // Only the hybrid Pages handler may attach the forwarded middleware
          // context. The App Router also rejects any copy without the dev key.
          removeForwardedMiddlewareContext(req);
          next();
        });

        // Watch route files for additions/removals to invalidate route cache.
        const pageExtensions = fileMatcher.extensionRegex;

        // Build a long-lived ModuleRunner for loading all Pages Router modules
        // (middleware, API routes, SSR page rendering) on every request.
        //
        // We must NOT use server.ssrLoadModule() here: when @cloudflare/vite-plugin
        // is present its environments replace the SSR transport, causing
        // SSRCompatModuleRunner to crash with:
        //   TypeError: Cannot read properties of undefined (reading 'outsideEmitter')
        // on the very first request.
        //
        // createDirectRunner() builds a runner on environment.fetchModule() which
        // is a plain async method — safe with all plugin combinations, including
        // @cloudflare/vite-plugin.
        //
        // The runner is created lazily on first use so that all environments are
        // fully registered before we inspect them. We prefer "ssr", then any
        // non-"rsc" environment, then whatever is available.
        let pagesRunner: import("vite/module-runner").ModuleRunner | null = null;
        const getTrustedDevRevalidateOrigin = () => {
          const resolved = server.resolvedUrls?.local[0];
          if (resolved) {
            try {
              return new URL(resolved).origin;
            } catch {
              // Fall through to the HTTP server address below.
            }
          }
          const address = server.httpServer?.address();
          const port =
            typeof address === "object" && address ? address.port : server.config.server.port;
          return `http://localhost:${port}`;
        };
        // Reuse the Pages SSR handler across requests. Every createSSRHandler
        // input is stable for the dev session (server, runner, config,
        // middlewarePath) except `routes`, which is the cached pagesRouter array
        // — a new reference only when the route set changes (invalidateRouteCache
        // -> re-scan). Keying on `routes` rebuilds exactly then and reuses the
        // handler otherwise, instead of re-running it for every request.
        // Middleware and page export-kind edits explicitly clear the cache
        // below because their client manifests are derived from source files.
        let cachedSSRHandler: {
          routes: Awaited<ReturnType<typeof pagesRouter>>;
          handler: ReturnType<typeof createSSRHandler>;
        } | null = null;
        const devPageRouteDataKinds = new Map<string, "static" | "server" | "none">();
        function classifyDevPageFile(filePath: string): "static" | "server" | "none" {
          const cached = devPageRouteDataKinds.get(filePath);
          if (cached) return cached;

          let dataKind: "static" | "server" | "none" = "none";
          try {
            const source = fs.readFileSync(filePath, "utf8");
            dataKind = hasExportedName(source, "getStaticProps")
              ? "static"
              : hasExportedName(source, "getServerSideProps")
                ? "server"
                : "none";
          } catch {
            // Dev can race with an editor deleting/renaming a page file.
          }
          devPageRouteDataKinds.set(filePath, dataKind);
          return dataKind;
        }
        // Selected up front, before SSR warmup can transform pages there, so
        // vinext:validate-client-graph-server-apis knows this environment
        // loads Pages Router pages without an importer.
        const pagesEnvironment =
          server.environments["ssr"] ??
          Object.values(server.environments).find((e) => e !== server.environments["rsc"]) ??
          Object.values(server.environments)[0];
        pagesDevEnvironments.add(pagesEnvironment);
        function getPagesRunner() {
          if (!pagesRunner) {
            pagesRunner = createDirectRunner(pagesEnvironment);
          }
          return pagesRunner;
        }

        /**
         * Invalidate the virtual RSC entry module in Vite's module graph.
         *
         * The App Router route table is baked into the virtual RSC entry
         * at generation time. When routes are added or removed, clearing
         * the route cache alone is not enough: the virtual module must
         * also be invalidated so Vite re-calls the load() hook to
         * regenerate the entry with the updated route table.
         */
        function invalidateRscEntryModule() {
          const rscEnv = server.environments["rsc"];
          if (!rscEnv) return;
          const mod = rscEnv.moduleGraph.getModuleById(RESOLVED_RSC_ENTRY);
          if (mod) {
            rscEnv.moduleGraph.invalidateModule(mod);
            rscEnv.hot.send({ type: "full-reload" });
          }
        }

        function invalidateRootParamsModule() {
          for (const env of Object.values(server.environments)) {
            const mod = env.moduleGraph.getModuleById(RESOLVED_ROOT_PARAMS);
            if (mod) env.moduleGraph.invalidateModule(mod);
          }
        }

        function invalidateHybridClientEntries() {
          if (!hasAppDir || !hasPagesDir) return;
          for (const env of Object.values(server.environments)) {
            for (const id of [RESOLVED_CLIENT_ENTRY, RESOLVED_APP_BROWSER_ENTRY]) {
              const mod = env.moduleGraph.getModuleById(id);
              if (mod) env.moduleGraph.invalidateModule(mod);
            }
          }
          server.ws.send({ type: "full-reload" });
        }

        function invalidatePagesServerEntry() {
          for (const env of Object.values(server.environments)) {
            const mod = env.moduleGraph.getModuleById(RESOLVED_SERVER_ENTRY);
            if (mod) env.moduleGraph.invalidateModule(mod);
          }
          pagesRunner?.clearCache();
        }

        function invalidatePagesModuleDependencies(
          filePath: string,
          event: "create" | "update" | "delete",
        ) {
          if (devPagesModuleDependencyStores.size === 0) return;
          // Vite invalidates every module when a tsconfig.json changes.
          if (path.basename(filePath) === "tsconfig.json") {
            devPagesModuleDependencyStores.clear();
            return;
          }
          // Module ids are real paths, while chokidar reports paths under the
          // watched root, which can be a symlink. A deleted file has no real
          // path left, but its directory does.
          const files = new Set([
            toSlash(filePath),
            canonicalizeFilePath(filePath),
            path.join(canonicalizeFilePath(path.dirname(filePath)), path.basename(filePath)),
          ]);
          // Imports resolve through a file symlink to its target, and a deleted
          // link no longer says what that was. A deleted file an import could
          // load that matches no entry may have been such a link, so drop all.
          const unmappedDelete =
            event === "delete" && (isScriptModuleId(filePath) || isStylesheetSpecifier(filePath));
          for (const store of devPagesModuleDependencyStores.values()) {
            if (!store.invalidate([...files], event) && unmappedDelete) store.clear();
          }
        }

        function invalidatePagesClientAssetsModule() {
          for (const env of Object.values(server.environments)) {
            const mod = env.moduleGraph.getModuleById(RESOLVED_PAGES_CLIENT_ASSETS);
            if (mod) env.moduleGraph.invalidateModule(mod);
          }
          pagesRunner?.clearCache();
        }

        function invalidatePagesHydrationProxies() {
          // Vite caches transformed inline HTML modules by their proxy ID.
          // A newly rendered page can replace the proxy's source without
          // invalidating that transformed module, leaving the old route data
          // manifest in browsers even after a full reload.
          const graph = server.environments.client?.moduleGraph;
          if (!graph) return;
          for (const mod of graph.idToModuleMap.values()) {
            if (mod.id?.includes("?html-proxy&index=")) {
              graph.invalidateModule(mod);
            }
          }
        }

        function invalidateAppRouteManifestModule() {
          for (const env of Object.values(server.environments)) {
            const mod = env.moduleGraph.getModuleById(RESOLVED_APP_ROUTE_MANIFEST);
            if (mod) env.moduleGraph.invalidateModule(mod);
          }
        }

        function invalidateAppRoutingModules() {
          invalidateAppRouteCache();
          invalidateMetadataFileCache();
          invalidateRscEntryModule();
          invalidateRootParamsModule();
          invalidateAppRouteManifestModule();
        }

        // A page, layout, default or route handler that changes its `runtime`
        // export moves a route between the canonical and the Edge module graph,
        // which the RSC entry's generated imports name (cloudflare/vinext#2935).
        let appRouteRuntimeValidation: Promise<void> = Promise.resolve();
        function revalidateAppRouteRuntime(filePath: string) {
          if (
            !hasAppDir ||
            devAppRouteRuntimeFingerprint === null ||
            !shouldRevalidateAppRouteRuntimeFile(appDir, filePath, fileMatcher)
          ) {
            return;
          }

          appRouteRuntimeValidation = appRouteRuntimeValidation
            .catch(() => {})
            .then(async () => {
              const routes = await appRouter(appDir, nextConfig?.pageExtensions, fileMatcher);
              const routeRuntimes = resolveAppRouteBuildRuntimes(
                routes,
                pageExtensionsIncludeMdx(nextConfig?.pageExtensions ?? [])
                  ? await loadMdxEsmReader(root)
                  : null,
              );
              const nextFingerprint = createAppRouteRuntimeFingerprint(routes, routeRuntimes);
              if (nextFingerprint === devAppRouteRuntimeFingerprint) return;
              invalidateRscEntryModule();
            })
            .catch((error) => {
              server.config.logger.error(
                `[vinext] Failed to revalidate App route runtimes: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            });
        }

        let hybridRouteValidationError: Error | null = null;
        function sendHybridRouteValidationError(error: Error) {
          server.ws.send({
            type: "error",
            err: { message: error.message, stack: error.stack ?? error.message },
          });
        }
        server.ws.on("connection", () => {
          if (hybridRouteValidationError)
            sendHybridRouteValidationError(hybridRouteValidationError);
        });
        async function revalidateHybridRoutes() {
          try {
            const [appRoutes, pageRoutes, apiRoutes] = await Promise.all([
              appRouter(appDir, nextConfig?.pageExtensions, fileMatcher),
              pagesRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher),
              apiRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher),
            ]);
            validateHybridRouteConflicts(
              [...pageRoutes, ...apiRoutes].map((route) => ({
                ...route,
                sourcePath: path.relative(root, route.filePath),
              })),
              appRoutes
                .filter((route) => route.pagePath !== null || route.routePath !== null)
                .map((route) => ({
                  ...route,
                  sourcePath: path.relative(root, route.pagePath ?? route.routePath!),
                })),
            );
            if (hybridRouteValidationError) {
              hybridRouteValidationError = null;
              server.ws.send({ type: "full-reload" });
            }
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            hybridRouteValidationError = err;
            sendHybridRouteValidationError(err);
          }
        }

        // Strict App Router route matching, reported in dev like Next.js's
        // dev bundler: each new set of errors is logged once with the opt-out
        // warning and shown in the overlay, and the server keeps running so the
        // structure can be fixed (setup-dev-bundler.ts).
        let previousStrictRouteMatchingErrors: string | null = null;
        let strictRouteMatchingError: Error | null = null;
        server.ws.on("connection", () => {
          if (strictRouteMatchingError) sendHybridRouteValidationError(strictRouteMatchingError);
        });
        function revalidateStrictRouteMatching() {
          if (!hasAppDir || !nextConfig.strictRouteMatching) return;
          let errors: Error[];
          try {
            errors = findStrictRouteMatchingErrors({ appDir, root, matcher: fileMatcher });
          } catch (error) {
            errors = [error instanceof Error ? error : new Error(String(error))];
          }
          const key = errors.map((error) => error.message).join("\n\n") || null;
          if (key !== null && key !== previousStrictRouteMatchingErrors) {
            for (const error of errors) console.error(error.message);
            warnStrictRouteMatchingDefaultOnce();
          }
          strictRouteMatchingError = combineStrictRouteMatchingErrors(errors);
          if (strictRouteMatchingError) {
            sendHybridRouteValidationError(strictRouteMatchingError);
          } else if (previousStrictRouteMatchingErrors !== null) {
            server.ws.send({ type: "full-reload" });
          }
          previousStrictRouteMatchingErrors = key;
        }

        function isPagesAppFile(filePath: string): boolean {
          const relativePath = path.relative(pagesDir, filePath);
          return (
            !relativePath.includes("/") &&
            relativePath.startsWith("_app.") &&
            fileMatcher.extensionRegex.test(filePath)
          );
        }

        function isPotentialPagesAssetGraphScript(filePath: string): boolean {
          const cleanPath = stripViteModuleQuery(filePath);
          if (!path.isAbsolute(cleanPath)) return false;
          if (!isScriptModuleId(cleanPath) || cleanPath.endsWith(".d.ts")) return false;
          const relativeRootPath = path.relative(root, cleanPath);
          if (relativeRootPath.startsWith("..") || path.isAbsolute(relativeRootPath)) return false;
          if (
            relativeRootPath.includes("/node_modules/") ||
            relativeRootPath.startsWith("node_modules/")
          ) {
            return false;
          }
          const relativeAppPath = path.relative(appDir, cleanPath);
          return relativeAppPath.startsWith("..") || path.isAbsolute(relativeAppPath);
        }

        function warnRouteTypeGenerationFailure(error: unknown) {
          server.config.logger.warn(
            `[vinext] Failed to regenerate route types: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }

        // Route type generation and hybrid route validation share one runner:
        // a watcher burst during a pass asks for one trailing pass over the
        // latest files, so a route removed and restored mid-scan publishes
        // its conflict once (cloudflare/vinext#5083, vercel/next.js#102735).
        let routeTypesDirty = true;
        const rescanRoutes = createDevRouteRescan(async () => {
          if (routeTypesDirty) {
            routeTypesDirty = false;
            try {
              await writeRouteTypes();
            } catch (error) {
              warnRouteTypeGenerationFailure(error);
            }
          }
          if (hasAppDir && hasPagesDir) await revalidateHybridRoutes();
        });

        void rescanRoutes();
        revalidateStrictRouteMatching();

        // Node throws on unhandled 'error' events on sockets. When a browser
        // drops the connection mid-response (common in dev: HMR triggers a
        // reload while an RSC stream is still flushing), the next res.write
        // surfaces ECONNRESET on res.socket with no listener attached and
        // takes down the process. A no-op listener on every connection
        // neutralises the throw without hiding write failures from callers.
        // Matches the guard Vite's HMR server and Next.js install for the
        // same reason. See cloudflare/vinext#905.
        server.httpServer?.on("connection", (socket) => {
          socket.on("error", () => {});
        });

        const configuredPublicDir =
          server.config.publicDir === "" ? false : (server.config.publicDir as string | false);
        const devPublicDir =
          configuredPublicDir === false
            ? null
            : path.resolve(toSlash(server.config.root), toSlash(configuredPublicDir));
        devPublicFileRoutes = new Set(scanPublicFileRoutes(root, configuredPublicDir));
        const publicRoutesForFile = (filePath: string): string[] | null => {
          if (devPublicDir === null) return null;
          const cleanPath = toSlash(stripViteModuleQuery(filePath));
          const relativePath = path.relative(devPublicDir, cleanPath);
          if (
            relativePath === "" ||
            relativePath.startsWith("../") ||
            path.isAbsolute(relativePath)
          ) {
            return null;
          }
          return [publicFileRouteKey(`/${relativePath}`)];
        };
        const updatePublicFileRoute = (filePath: string, present: boolean): void => {
          const routes = publicRoutesForFile(filePath);
          if (routes === null || devPublicFileRoutes === null) return;
          let changed = false;
          for (const route of routes) {
            const routeChanged = present
              ? !devPublicFileRoutes.has(route)
              : devPublicFileRoutes.has(route);
            if (!routeChanged) continue;
            changed = true;
            if (present) devPublicFileRoutes.add(route);
            else devPublicFileRoutes.delete(route);
          }
          if (!changed) return;
          if (hasAppDir) invalidateRscEntryModule();
          if (hasCloudflarePlugin && hasPagesDir && !hasAppDir) invalidatePagesServerEntry();
        };

        function invalidatePagesMiddlewareMatcher(filePath: string) {
          if (!hasPagesDir || !middlewarePath || toSlash(filePath) !== middlewarePath) return;
          // The handler snapshots this matcher in each __NEXT_DATA__ response.
          // Editors may save via unlink/add instead of a change event.
          cachedSSRHandler = null;
          server.ws.send({ type: "full-reload" });
        }

        server.watcher.on("add", (filePath: string) => {
          if (typeScriptVersionCheck && isTypeScriptIntentFile(filePath, typeScriptVersionCheck)) {
            const typeScriptWarning = getTypeScriptVersionWarning(typeScriptVersionCheck);
            if (typeScriptWarning) {
              console.warn(`[vinext] ${typeScriptWarning}`);
              typeScriptVersionCheck = null;
            }
          }
          invalidatePagesModuleDependencies(filePath, "create");
          invalidatePagesMiddlewareMatcher(filePath);
          updatePublicFileRoute(filePath, true);
          let routeChanged = false;
          const pagesAppChanged = isPagesAppFile(filePath);
          const pagesAssetGraphScriptChanged = isPotentialPagesAssetGraphScript(filePath);
          if (
            hasPagesDir &&
            (pagesAppChanged || STYLESHEET_FILE_RE.test(filePath) || pagesAssetGraphScriptChanged)
          ) {
            invalidatePagesClientAssetsModule();
          }
          // chokidar reports native separators on Windows; pagesDir is canonical slash.
          if (
            hasPagesDir &&
            toSlash(filePath).startsWith(pagesDir) &&
            pageExtensions.test(filePath)
          ) {
            devPageRouteDataKinds.delete(toSlash(filePath));
            invalidateRouteCache(pagesDir);
            routeChanged = true;
          }
          if (hasAppDir && shouldInvalidateAppRouteFile(appDir, filePath, fileMatcher)) {
            invalidateAppRoutingModules();
            routeTypesDirty = true;
            routeChanged = true;
          }
          if (routeChanged) {
            invalidatePagesServerEntry();
            if (hasPagesDir) invalidatePagesHydrationProxies();
            if (!hasAppDir) server.ws.send({ type: "full-reload" });
            invalidateHybridClientEntries();
            if (hasAppDir) void rescanRoutes();
            revalidateStrictRouteMatching();
          }
        });
        server.watcher.on("change", (filePath: string) => {
          invalidatePagesModuleDependencies(filePath, "update");
          invalidatePagesMiddlewareMatcher(filePath);
          if (
            hasPagesDir &&
            toSlash(filePath).startsWith(pagesDir) &&
            pageExtensions.test(filePath)
          ) {
            // The handler snapshots each page's data-loading exports for the
            // client hydration manifest, which can change without a new route.
            const pageFile = toSlash(filePath);
            const previousKind = devPageRouteDataKinds.get(pageFile);
            devPageRouteDataKinds.delete(pageFile);
            if (previousKind !== undefined && previousKind !== classifyDevPageFile(pageFile)) {
              cachedSSRHandler = null;
              invalidatePagesHydrationProxies();
              server.ws.send({ type: "full-reload" });
            }
          }
          const pagesAppChanged = isPagesAppFile(filePath);
          const pagesAssetGraphScriptChanged = isPotentialPagesAssetGraphScript(filePath);
          if (
            hasPagesDir &&
            (pagesAppChanged || STYLESHEET_FILE_RE.test(filePath) || pagesAssetGraphScriptChanged)
          ) {
            invalidatePagesClientAssetsModule();
          }
          revalidateAppRouteRuntime(filePath);
        });
        server.watcher.on("unlink", (filePath: string) => {
          invalidatePagesModuleDependencies(filePath, "delete");
          invalidatePagesMiddlewareMatcher(filePath);
          updatePublicFileRoute(filePath, false);
          let routeChanged = false;
          const pagesAppChanged = isPagesAppFile(filePath);
          const pagesAssetGraphScriptChanged = isPotentialPagesAssetGraphScript(filePath);
          if (
            hasPagesDir &&
            (pagesAppChanged || STYLESHEET_FILE_RE.test(filePath) || pagesAssetGraphScriptChanged)
          ) {
            invalidatePagesClientAssetsModule();
          }
          // chokidar reports native separators on Windows; pagesDir is canonical slash.
          if (
            hasPagesDir &&
            toSlash(filePath).startsWith(pagesDir) &&
            pageExtensions.test(filePath)
          ) {
            devPageRouteDataKinds.delete(toSlash(filePath));
            invalidateRouteCache(pagesDir);
            routeChanged = true;
          }
          if (hasAppDir && shouldInvalidateAppRouteFile(appDir, filePath, fileMatcher)) {
            invalidateAppRoutingModules();
            routeTypesDirty = true;
            routeChanged = true;
          }
          if (routeChanged) {
            invalidatePagesServerEntry();
            if (hasPagesDir) invalidatePagesHydrationProxies();
            if (!hasAppDir) server.ws.send({ type: "full-reload" });
            invalidateHybridClientEntries();
            if (hasAppDir) void rescanRoutes();
            revalidateStrictRouteMatching();
          }
        });

        type DevPagesMiddleware = (
          req: import("node:http").IncomingMessage,
          res: import("node:http").ServerResponse,
          next: (error?: unknown) => void,
        ) => Promise<void>;
        let handlePagesMiddleware: DevPagesMiddleware | null = null;
        const isExistingDevPublicFile = (requestPathname: string): boolean =>
          devPublicFileRoutes?.has(requestPathname) === true;
        const isUnsupportedDevPublicRequest = (
          req: import("node:http").IncomingMessage,
          pathnameState: "pre-base" | "post-base" = "pre-base",
        ): boolean => {
          if (req.method === "GET" || req.method === "HEAD") return false;
          let pathname: string;
          try {
            pathname = normalizePathnameForRouteMatchStrict(
              new URL(req.url ?? "/", "http://vinext.invalid").pathname,
            );
          } catch {
            return false;
          }
          const basePath = nextConfig?.basePath ?? "";
          if (pathnameState === "pre-base" && basePath) {
            if (!hasBasePath(pathname, basePath)) return false;
            pathname = stripBasePath(pathname, basePath);
          }
          return isExistingDevPublicFile(pathname);
        };

        // Like Next.js, redirect any path containing a backslash or a repeated
        // slash once the origin check (vinext:dev-origin-check) has passed
        // (router-server.ts runs blockCrossSiteDEV before resolveRoutes) and
        // before anything below parses it: `new URL("//", base)` throws, and
        // `//host/x` parses as a different origin.
        server.middlewares.use((req, res, next) => {
          if (!sendRepeatedSlashRedirect(req.url ?? "/", res)) next();
        });

        // Next.js's priority basePath root redirect. It must run before Vite's
        // base middleware, which 404s `/docs` and strips `/docs/` to `/`. Like
        // the production adapters' `URL.pathname`, match the canonical spelling
        // (`/docs/%2e` is `/docs/`).
        server.middlewares.use((req, res, next) => {
          const url = canonicalizeRequestUrlPathname(req.url ?? "/");
          const queryIndex = url.indexOf("?");
          const pathname = queryIndex === -1 ? url : url.slice(0, queryIndex);
          const search = queryIndex === -1 ? "" : url.slice(queryIndex);
          const basePath = nextConfig.basePath ?? "";
          const redirect = basePathRootRedirect(
            pathname,
            basePath,
            nextConfig.trailingSlash,
            search,
            {
              i18n: nextConfig.i18n,
              hostname: req.headers.host,
              skipProxyUrlNormalize: nextConfig.skipProxyUrlNormalize,
            },
          );
          if (redirect) {
            res.writeHead(redirect.status, { Location: redirect.headers.get("Location") ?? "/" });
            res.end();
            return;
          }
          // Without trailingSlash the bare basePath is the canonical root;
          // give Vite's base middleware the spelling it accepts.
          if (basePath && !nextConfig.trailingSlash && pathname === basePath) {
            req.url = `${basePath}/${search}`;
          }
          next();
        });

        // Match Next.js dev behavior: allow the server to start, then reject
        // /_next requests while public/_next exists. Like next-dev-server.ts,
        // this runs after the repeated-slash redirect but before Vite's
        // public-file middleware, and re-checks the filesystem on every request,
        // so creating the directory after startup cannot bypass the guard.
        server.middlewares.use((req, _res, next) => {
          try {
            assertNoPublicNextRequestConflict({
              root: server.config.root,
              publicDir: server.config.publicDir === "" ? null : server.config.publicDir,
              basePath: nextConfig.basePath ?? "",
              requestUrl: req.url ?? "/",
            });
            next();
          } catch (error) {
            next(error);
          }
        });

        // Vite serves public files for every method. Intercept only mutations
        // to known public files before Vite's internals, then run the canonical
        // Pages pipeline so config/middleware ordering and headers are retained.
        server.middlewares.use((req, res, next) => {
          if (!hasPagesDir || !handlePagesMiddleware || !isUnsupportedDevPublicRequest(req)) {
            return next();
          }
          void handlePagesMiddleware(req, res, next).catch(next);
        });

        installDevStackSourcemapMiddleware(server);

        // Return a function to register middleware AFTER Vite's built-in middleware
        return () => {
          const skipViteInternalsOutsideBasePath = patchViteBaseMiddleware(
            server,
            nextConfig?.basePath ?? "",
          );
          const viteFilesystemMiddlewares = server.middlewares.stack
            .filter(({ handle }) => {
              const name = typeof handle === "function" ? handle.name : "";
              return name === "viteServePublicMiddleware" || name === "viteServeStaticMiddleware";
            })
            .map(({ handle }) => handle)
            .filter(
              (handle): handle is import("vite").Connect.NextHandleFunction =>
                typeof handle === "function",
            );

          // The patched Vite sirv middleware serves public files for every
          // method. In App-only and Cloudflare dev projects, let mutations pass
          // through to the framework request handler. App Router applies the
          // canonical middleware -> beforeFiles -> filesystem ordering; the
          // Cloudflare plugin delegates to the Worker/miniflare request path.
          if ((hasAppDir && !hasPagesDir) || hasCloudflarePlugin) {
            const publicMiddlewareEntry = server.middlewares.stack.find(
              ({ handle }) =>
                typeof handle === "function" && handle.name === "viteServePublicMiddleware",
            );
            const viteServePublic = publicMiddlewareEntry?.handle as
              | import("vite").Connect.NextHandleFunction
              | undefined;
            if (publicMiddlewareEntry && viteServePublic) {
              const vinextServePublicMiddleware: import("vite").Connect.NextHandleFunction = (
                req,
                res,
                next,
              ) => {
                // Vite's base middleware runs before its public middleware,
                // so req.url may already have had nextConfig.basePath removed.
                if (isUnsupportedDevPublicRequest(req, "post-base")) return next();
                return viteServePublic(req, res, next);
              };
              publicMiddlewareEntry.handle = vinextServePublicMiddleware;
            }
          }

          // Runs after the lookups above, which keep the unwrapped Vite
          // filesystem middlewares for rewrites served from public files.
          skipViteInternalsOutsideBasePath();

          const serveRewrittenViteFilesystemRoute = async (
            req: import("node:http").IncomingMessage,
            res: import("node:http").ServerResponse,
            requestPathname: string,
            stagedHeaders: Record<string, string | string[]>,
          ): Promise<boolean> => {
            const originalUrl = req.url;
            const originalStatusCode = res.statusCode;
            const originalStatusMessage = res.statusMessage;
            const originalHeaders = res.getHeaders();

            req.url = requestPathname;
            for (const [key, value] of Object.entries(stagedHeaders)) {
              res.setHeader(key, value);
            }

            const restore = () => {
              req.url = originalUrl;
              res.statusCode = originalStatusCode;
              res.statusMessage = originalStatusMessage;
              for (const key of Object.keys(res.getHeaders())) res.removeHeader(key);
              for (const [key, value] of Object.entries(originalHeaders)) {
                if (value !== undefined) res.setHeader(key, value);
              }
            };

            try {
              for (const middleware of viteFilesystemMiddlewares) {
                const outcome = await new Promise<"next" | "served">((resolve, reject) => {
                  let settled = false;
                  const settle = (value: "next" | "served", error?: unknown) => {
                    if (settled) return;
                    settled = true;
                    res.off("finish", onServed);
                    res.off("close", onServed);
                    if (error) reject(error);
                    else resolve(value);
                  };
                  const onServed = () => settle("served");
                  res.once("finish", onServed);
                  res.once("close", onServed);
                  middleware(req, res, (error?: unknown) => settle("next", error));
                  if (res.writableEnded) settle("served");
                });
                if (outcome === "served") {
                  req.url = originalUrl;
                  return true;
                }
              }
            } catch (error) {
              restore();
              throw error;
            }

            restore();
            return false;
          };

          // Environments are ready in this post-configure hook. Initialize before
          // the first Pages request starts tracing, including in hybrid apps.
          // App instrumentation must share the request handler's RSC runner for
          // react-server conditions and module state. Workers initialize in their
          // own runtime through the generated RSC entry instead of the Node host.
          const pagesInstrumentationReady = (async () => {
            if (!instrumentationPath || (hasAppDir && hasCloudflarePlugin)) return;
            if (hasAppDir) {
              const environment = server.environments["rsc"];
              // External runtimes (such as Nitro) initialize in their own entry.
              if (!isRunnableDevEnvironment(environment)) return;
              return runInstrumentation(environment.runner, instrumentationPath);
            } else {
              return runInstrumentation(getPagesRunner(), instrumentationPath);
            }
          })();
          // Vite's post-configure hook is synchronous. Attach a rejection
          // handler immediately, then let every Pages request await the original
          // promise so startup failures are propagated instead of serving
          // requests without instrumentation.
          void pagesInstrumentationReady.catch(() => {});
          // @vitejs/plugin-rsc writes the App Router Response straight to Node,
          // so scope a public-file server to each request for rewrites that
          // resolve to public files (the handler returns a static-file signal).
          // Workers and external runtimes resolve signals in their own entry.
          const appRscEnvironment = hasAppDir ? server.environments["rsc"] : undefined;
          const devPublicDir = server.config.publicDir;
          if (
            appRscEnvironment &&
            !hasCloudflarePlugin &&
            isRunnableDevEnvironment(appRscEnvironment) &&
            devPublicDir
          ) {
            const devStaticFileServerStorage = getDevStaticFileServerStorage();
            const serveStaticFile: DevStaticFileServer = (pathname, request) =>
              serveDevPublicFile(devPublicDir, pathname, request, server.config.server.headers);
            server.middlewares.use((_req, _res, next) => {
              devStaticFileServerStorage.run(serveStaticFile, () => next());
            });
          }

          // App Router request logging in dev server
          //
          // For App Router, the RSC plugin handles requests internally.
          // We install a timing middleware here that:
          //   1. Intercepts writeHead() to pluck the X-Vinext-Timing header
          //      (compileMs,renderMs) that the RSC entry attaches before
          //      it is flushed to the client.
          //   2. Logs the full request after res finishes, using those timings.
          if (hasAppDir) {
            server.middlewares.use((req, res, next) => {
              const url = req.url ?? "/";
              // Skip Vite internals, HMR, and static assets. RSC wire requests
              // (`RSC: 1`) are soft navigations and are logged like any other
              // page request.
              const [pathname] = url.split("?");
              if (
                url.startsWith("/@") ||
                url.startsWith("/__vite") ||
                url.startsWith("/node_modules") ||
                (url.includes(".") && !pathname.endsWith(".html"))
              ) {
                return next();
              }
              const _reqStart = now();
              const _reqWallStart = Date.now();
              let _compileMs: number | undefined;
              let _renderMs: number | undefined;

              // Intercept setHeader and writeHead so we can strip X-Vinext-Timing
              // before it reaches the client and capture the compile/render split.
              // The RSC plugin may set headers either way depending on its version.
              // Parse the three-part X-Vinext-Timing header:
              //   "handlerStart,inHandlerCompileMs,renderMs"
              //
              // True compile time = time the RSC plugin spent loading/transforming
              // modules before our handler code ran, plus any in-handler work before
              // renderToReadableStream. Concretely:
              //   compileMs = (handlerStart - _reqWallStart) + inHandlerCompileMs
              //   renderMs  = renderMs from header, or -1 for RSC-only (soft-nav)
              //               responses where rendering is not measured in the handler.
              //               In that case the middleware computes render time as
              //               totalMs - compileMs.
              //
              // handlerStart is the wall-clock time at the very top of the RSC
              // handler. _reqWallStart is recorded here in the Node middleware,
              // one stack frame before the RSC plugin loads the module. The gap
              // between them is exactly the Vite compile/transform cost. Both
              // are Date.now() values because the handler may run in workerd,
              // whose performance.now() does not share Node's time origin.
              function _parseTiming(raw: unknown) {
                const [handlerStart, inHandlerCompileMs, renderMs] = String(raw)
                  .split(",")
                  .map((v) => Number(v));
                if (
                  !Number.isNaN(handlerStart) &&
                  !Number.isNaN(inHandlerCompileMs) &&
                  inHandlerCompileMs !== -1
                ) {
                  _compileMs =
                    Math.max(0, Math.round(handlerStart - _reqWallStart)) + inHandlerCompileMs;
                }
                if (!Number.isNaN(renderMs) && renderMs !== -1) {
                  _renderMs = renderMs;
                }
              }

              const _origSetHeader = res.setHeader.bind(res);
              res.setHeader = function (name, value) {
                if (name.toLowerCase() === VINEXT_TIMING_HEADER) {
                  _parseTiming(value);
                  return res; // drop the header — don't forward to client
                }
                return _origSetHeader(name, value);
              };

              const _origWriteHead = res.writeHead.bind(res);
              // oxlint-disable-next-line typescript/no-explicit-any
              res.writeHead = function (statusCode, ...args: any[]) {
                // Normalise the optional headers argument (may be reason, headers object, or both).
                let headers: Record<string, unknown> | undefined;
                const [reasonOrHeaders, maybeHeaders] = args;
                if (typeof reasonOrHeaders === "string") {
                  headers = maybeHeaders;
                } else {
                  headers = reasonOrHeaders;
                }

                // Pull timing out of the headers object when present.
                if (headers && typeof headers === "object" && !Array.isArray(headers)) {
                  const timingKey = Object.keys(headers).find(
                    (k) => k.toLowerCase() === VINEXT_TIMING_HEADER,
                  );
                  if (timingKey) {
                    _parseTiming(headers[timingKey]);
                    delete headers[timingKey];
                  }
                }

                return _origWriteHead(statusCode, ...args);
              };

              res.on("finish", () => {
                const totalMs = now() - _reqStart;

                // For RSC-only responses (soft nav), renderMs is -1 (sentinel meaning
                // "not measured in the handler"). Compute it as totalMs - compileMs,
                // which is how long the RSC stream took to fully flush to the client —
                // matching what Next.js shows for soft navigations.
                const resolvedRenderMs =
                  _renderMs !== undefined
                    ? _renderMs
                    : _compileMs !== undefined
                      ? Math.max(0, Math.round(totalMs - _compileMs))
                      : undefined;

                logRequest({
                  // Log TRACE, not the stand-in a Fetch Request carries it as.
                  method: fromFetchRequestMethod(req.method ?? "GET"),
                  url,
                  status: res.statusCode,
                  totalMs,
                  compileMs: _compileMs,
                  renderMs: resolvedRenderMs,
                });
              });

              next();
            });
          }

          const handlePagesRequest = async (
            req: import("node:http").IncomingMessage,
            res: import("node:http").ServerResponse,
            next: (err?: unknown) => void | Promise<void>,
          ): Promise<void> => {
            try {
              let url: string = req.url ?? "/";
              const originalRequestUrl = url;
              // ── Cross-origin request protection (defense-in-depth) ──────
              // The vinext:dev-origin-check middleware already blocks cross-origin
              // requests before Vite serves any content. This second check
              // guards the Pages Router handler specifically, in case the
              // middleware ordering changes or new middleware is added between
              // the two. Both calls use the same validateDevRequest() function.
              const blockReason = validateDevRequest(
                {
                  origin: req.headers.origin as string | undefined,
                  host: req.headers.host,
                  "x-forwarded-host": req.headers["x-forwarded-host"] as string | undefined,
                  "sec-fetch-site": req.headers["sec-fetch-site"] as string | undefined,
                  "sec-fetch-mode": req.headers["sec-fetch-mode"] as string | undefined,
                },
                nextConfig?.allowedDevOrigins,
              );
              if (blockReason) {
                console.warn(`[vinext] Blocked dev request: ${blockReason} (${url})`);
                res.writeHead(403, { "Content-Type": "text/plain" });
                res.end("Forbidden");
                return;
              }
              let revalidationHostname: string | null = null;
              if (req.headers[VINEXT_REVALIDATE_HOST_HEADER] !== undefined) {
                const revalidationHeaders = new Headers();
                for (const [name, value] of Object.entries(req.headers)) {
                  if (value === undefined || name.startsWith(":")) continue;
                  revalidationHeaders.set(name, Array.isArray(value) ? value.join(", ") : value);
                }
                revalidationHostname = readTrustedRevalidationHostname(
                  revalidationHeaders,
                  nextConfig?.i18n,
                );
              }
              // Strip internal headers from inbound requests so they cannot be
              // forged to influence routing or impersonate internal state. Do it
              // before any branch below hands the request on, and in rawHeaders
              // too, so middleware, the SSR handler, API routes and the App
              // Router all see clean headers.
              removeRequestHeaders(req, STRIPPED_INTERNAL_REQUEST_HEADERS);
              const requestHost =
                revalidationHostname ??
                ((Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host) ||
                  "localhost");
              const requestOrigin = `http://${requestHost}`;
              const getUrlHostname = (requestUrl: string) => new URL(requestUrl).hostname;

              // Preserve the pre-Vite URL for middleware/config identity, but
              // first apply the same WHATWG dot-segment canonicalization as the
              // Request constructor. Other percent escapes remain untouched.
              const originalEncodedUrl = req.__vinextOriginalEncodedUrl ?? url;
              const originalEncodedPathname = originalEncodedUrl.split("?")[0];
              if (isOpenRedirectShaped(originalEncodedPathname)) {
                res.writeHead(404);
                res.end("This page could not be found");
                return;
              }
              const canonicalOriginalUrl = canonicalizeRequestUrlPathname(originalEncodedUrl);
              url = canonicalizeRequestUrlPathname(url);

              // Route the same path middleware is matched against. With
              // appType "custom", Vite never rewrites URLs to `.html`, so a
              // `.html` suffix came from the client. Like Next.js, it is part of
              // the path: `/about.html` does not route to pages/about.
              let middlewareUrl = canonicalOriginalUrl;
              let routeUrl = middlewareUrl;
              let pathname = url.split("?")[0];

              // Guard against protocol-relative URL open redirects.
              // Check the RAW pathname before decode/normalize so both literal
              // (//, /\) and percent-encoded (%5C, %2F) leading delimiters are
              // rejected. Encoded forms survive the segment-wise decode below
              // and would otherwise reach trailing-slash redirect emitters.
              if (isOpenRedirectShaped(pathname)) {
                res.writeHead(404);
                res.end("This page could not be found");
                return;
              }
              pathname = pathname.replaceAll("\\", "/");

              // Normalize the pathname to prevent path-confusion attacks.
              // decodeURIComponent prevents /%61dmin bypassing /admin matchers.
              // normalizePath collapses // and resolves . / .. segments.
              try {
                pathname = normalizePath(normalizePathnameForRouteMatchStrict(pathname));
              } catch {
                // Malformed percent-encoding (e.g. /%E0%A4%A) — return 400 instead of crashing.
                res.writeHead(400);
                res.end("Bad Request");
                return;
              }
              if (urlParserCreatesPagesDataPath(pathname)) {
                res.writeHead(404);
                res.end("This page could not be found");
                return;
              }

              // Preserve parser-ignored bytes until route param decoding. The
              // literal characters would otherwise disappear in new URL().
              pathname = encodeUrlParserIgnoredCharacters(pathname);
              // Keep url in sync with the normalized pathname so the pipeline
              // receives the decoded path for config rule matching.
              {
                const qs = url.includes("?") ? url.slice(url.indexOf("?")) : "";
                url = pathname + qs;
              }

              const capturedMiddlewarePath = middlewarePath;

              // Strip basePath prefix from URL for route matching.
              // All internal routing uses basePath-free paths.
              //
              // NOTE: When basePath is set, we also set Vite's `base` config to
              // `basePath + "/"`. Vite's connect middleware stack strips the base
              // prefix from req.url before passing it to our middleware, so the
              // URL will usually already lack the basePath prefix. Strip it here
              // only when Vite has not (the pre-Vite public-file hook), and don't
              // reject paths that don't start with basePath — Vite has already
              // done the filtering.
              const bp = nextConfig?.basePath ?? "";
              const viteBase = server.config.base;
              const viteBasePath =
                viteBase.startsWith("/") && viteBase !== "/" ? viteBase.replace(/\/+$/, "") : "";
              const routingBasePath = bp || viteBasePath;
              // Every URL below loses the basePath at most once: a route like
              // /docs/a under basePath /docs still starts with the basePath once
              // stripped. Middleware gets that basePath back, so record whether
              // it was there.
              const viteStrippedBasePath = originalRequestUrl !== originalEncodedUrl;
              let originalUrlHadBasePath = false;
              if (routingBasePath) {
                if (!viteStrippedBasePath && hasBasePath(pathname, routingBasePath)) {
                  const stripped = stripBasePath(pathname, routingBasePath);
                  const qs = url.includes("?") ? url.slice(url.indexOf("?")) : "";
                  url = stripped + qs;
                  pathname = stripped;
                }
                const middlewarePathname = middlewareUrl.split("?")[0];
                if (hasBasePath(middlewarePathname, routingBasePath)) {
                  originalUrlHadBasePath = true;
                  const middlewareQs = middlewareUrl.includes("?")
                    ? middlewareUrl.slice(middlewareUrl.indexOf("?"))
                    : "";
                  middlewareUrl = stripBasePath(middlewarePathname, routingBasePath) + middlewareQs;
                }
                const routePathname = routeUrl.split("?")[0];
                if (hasBasePath(routePathname, routingBasePath)) {
                  const routeQs = routeUrl.includes("?")
                    ? routeUrl.slice(routeUrl.indexOf("?"))
                    : "";
                  routeUrl = stripBasePath(routePathname, routingBasePath) + routeQs;
                }
              }
              let configMatchPathname = middlewareUrl.split("?")[0];

              if (nextConfig && !nextConfig.skipTrailingSlashRedirect) {
                const qs = url.includes("?") ? url.slice(url.indexOf("?")) : "";
                const trailingSlashRedirect = normalizeTrailingSlash(
                  routeUrl.split("?")[0],
                  req.__vinextOutsideBasePath ? "" : bp,
                  nextConfig.trailingSlash,
                  qs,
                );
                if (trailingSlashRedirect) {
                  const location = trailingSlashRedirect.headers.get("Location");
                  res.writeHead(
                    trailingSlashRedirect.status,
                    location ? { Location: location } : undefined,
                  );
                  res.end();
                  return;
                }
              }

              // When @cloudflare/vite-plugin is present, delegate the entire
              // Pages Router request pipeline to the Worker/miniflare side
              // before mutating _next/data URLs. The generated Worker entry
              // owns build-ID-aware data normalization and trusted protocol
              // classification.
              if (hasCloudflarePlugin) return next();

              // ── `_next/data` normalization (Pages Router) ──────────────
              // Client-side navigations in the Pages Router fetch
              // `/_next/data/<buildId>/<page>.json`. Route matching uses the
              // normalized page path, while skipProxyUrlNormalize preserves the
              // original URL for middleware. A stale build ID is likewise
              // deferred until after middleware so it may answer the raw URL.
              let isDataReq = false;
              let dataNotFoundResponse: Response | null = null;
              // Like page routing, data recognition reads the raw path: a
              // decoded `/_next/%64ata/...` is an ordinary page path.
              const rawRoutePathname = routeUrl.split("?")[0];
              if (isNextDataPathname(rawRoutePathname)) {
                // Use the plugin's resolved buildId so a user-supplied
                // `generateBuildId` in next.config.mjs is honored in dev —
                // matching the value embedded into the prod entry. Fall back
                // to the env-var define (set by the plugin) and finally
                // "development" if the plugin hasn't resolved a config yet.
                // Route and middleware identity come from the raw page path, as
                // for page requests and the production data normalization:
                // `/%66r/...` is no locale and `a%2561` decodes once.
                const rawDataMatch = parseNextDataPathname(rawRoutePathname, devBuildId);
                const dataMatch = rawDataMatch
                  ? parseNextDataPathname(pathname, devBuildId, true)
                  : null;
                if (dataMatch && rawDataMatch) {
                  isDataReq = true;
                  const qs = url.includes("?") ? url.slice(url.indexOf("?")) : "";
                  const addTrailingSlash = shouldAddTrailingSlashToPagesDataPath(
                    capturedMiddlewarePath !== null,
                    nextConfig?.trailingSlash === true,
                    nextConfig?.skipProxyUrlNormalize === true,
                  );
                  const pagePathname = normalizeNextDataPagePathname(
                    dataMatch.pagePathname,
                    addTrailingSlash,
                  );
                  const rawPagePathname = normalizeNextDataPagePathname(
                    rawDataMatch.pagePathname,
                    addTrailingSlash,
                  );
                  url = pagePathname + qs;
                  routeUrl = rawPagePathname + qs;
                  if (!nextConfig?.skipProxyUrlNormalize) middlewareUrl = routeUrl;
                  pathname = pagePathname;
                  configMatchPathname = rawPagePathname;
                  // Rewrite req.url so downstream middleware sees the page
                  // path, not the raw _next/data URL.
                  req.url = routeUrl;
                } else {
                  // Stale buildId or malformed path. Answer with a JSON 404
                  // after middleware (matching the prod-server path), which
                  // Next.js runs for it either way, so clients hard-navigate
                  // instead of parsing Vite's HTML 404 as JSON.
                  // Mirror Next.js pages-handler.ts: set x-nextjs-deployment-id on
                  // `_next/data` notFound exits for deployment-skew protection. Fixes #1829.
                  const deploymentId =
                    process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
                  const notFoundHeaders: Record<string, string> = {
                    "Content-Type": "application/json",
                  };
                  if (deploymentId) notFoundHeaders[NEXTJS_DEPLOYMENT_ID_HEADER] = deploymentId;
                  isDataReq = true;
                  dataNotFoundResponse = new Response("{}", {
                    status: 404,
                    headers: notFoundHeaders,
                  });
                }
              }

              // Snapshot of req.headers before middleware runs. Used for both
              // preMiddlewareReqCtx and the middleware Request itself. Intentionally
              // captured once here — applyRequestHeadersToNodeRequest() mutates
              // req.headers later, but by then this Headers object is no longer read.
              const nodeRequestHeaders = new Headers(
                Object.fromEntries(
                  Object.entries(req.headers)
                    // Drop `undefined` values and HTTP/2 pseudo-headers
                    // (`:method`/`:authority`/`:path`/`:scheme`, RFC 7540
                    // §8.1.2.1) — WHATWG `Headers` rejects `:`-prefixed names.
                    // See: https://github.com/cloudflare/vinext/issues/2013
                    .filter(([k, v]) => v !== undefined && !k.startsWith(":"))
                    .map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v)]),
                ),
              );
              // Only a recognized `/_next/data/...json` URL is a data request.
              // The inbound x-nextjs-data header is internal and must not let
              // callers opt normal URLs into the data redirect protocol.
              const isDataRequest = isDataReq;
              if (revalidationHostname) nodeRequestHeaders.set("host", revalidationHostname);

              // Build a Web Request for the pipeline (no body — middleware and
              // SSR read req directly). The pipeline only needs the body when
              // proxying external rewrites; that case is handled via
              // proxyNodeReqExternal in pipelineDeps below.
              const method = toFetchRequestMethod(req.method) ?? "GET";
              const webRequest = new Request(new URL(routeUrl, requestOrigin), {
                method,
                headers: nodeRequestHeaders,
                signal: signalFromNodeResponse(res),
              });

              const applyRequestHeadersToNodeRequest = (nextRequestHeaders: Headers) => {
                // The sealed forwarded context is only for the App Router. Drop
                // it from rawHeaders too so Pages handlers never see its key.
                removeForwardedMiddlewareContext(req);
                for (const key of Object.keys(req.headers)) {
                  delete req.headers[key];
                }
                for (const [key, value] of nextRequestHeaders) {
                  req.headers[key] = value;
                }
                // Like Next.js's toNodeOutgoingHttpHeaders, keep several
                // Set-Cookie values (iterated separately) as an array.
                const setCookies = nextRequestHeaders.getSetCookie();
                if (setCookies.length > 1) req.headers["set-cookie"] = setCookies;
              };

              // devRunMiddlewareAdapter: wraps the dev runMiddleware call and
              // returns a MiddlewareResult. Side-effects needed by App Router
              // hybrid mode (VINEXT_MW_CTX_HEADER) are applied here as a
              // side effect so the RSC entry sees them before rendering.
              const devRunMiddlewareAdapter: PagesPipelineDeps["runMiddleware"] =
                capturedMiddlewarePath
                  ? async (_request, _ctx, opts) => {
                      // Only trust X-Forwarded-Proto when behind a trusted proxy
                      const devTrustProxy =
                        process.env.VINEXT_TRUST_PROXY === "1" ||
                        (process.env.VINEXT_TRUSTED_HOSTS ?? "").split(",").some((h) => h.trim());
                      const rawProto = devTrustProxy
                        ? String(req.headers["x-forwarded-proto"] || "")
                            .split(",")[0]
                            .trim()
                        : "";
                      const mwProto =
                        rawProto === "https" || rawProto === "http" ? rawProto : "http";
                      const mwOrigin = `${mwProto}://${requestHost}`;
                      const middlewareRequestUrl = new URL(middlewareUrl, mwOrigin);
                      if (originalUrlHadBasePath) {
                        middlewareRequestUrl.pathname = restoreBasePath(
                          middlewareRequestUrl.pathname,
                          bp,
                        );
                      }
                      const middlewareRequest = new Request(middlewareRequestUrl, {
                        method: toFetchRequestMethod(req.method),
                        headers: nodeRequestHeaders,
                        signal: webRequest.signal,
                      });
                      const result = await runMiddleware(
                        getPagesRunner(),
                        capturedMiddlewarePath,
                        middlewareRequest,
                        nextConfig?.i18n,
                        nextConfig?.basePath,
                        nextConfig?.trailingSlash,
                        opts.isDataRequest,
                        pathname,
                        opts.isStaleDataRequest,
                        nextConfig?.skipTrailingSlashRedirect,
                        opts.restoreLocaleRootTrailingSlash,
                        nextConfig?.skipProxyUrlNormalize === true,
                        !req.__vinextOutsideBasePath,
                      );

                      // Forward middleware context to the RSC entry so it can
                      // populate _mwCtx without re-running the middleware function.
                      // This prevents double execution in hybrid app+pages dev mode.
                      if (hasAppDir && result.continue) {
                        const mwCtxEntries: [string, string][] = [];
                        if (result.responseHeaders) {
                          for (const [key, value] of result.responseHeaders) {
                            if (
                              key !== MIDDLEWARE_NEXT_HEADER &&
                              key !== MIDDLEWARE_REWRITE_HEADER
                            ) {
                              mwCtxEntries.push([key, value]);
                            }
                          }
                        }
                        const mwStatus = result.status ?? result.rewriteStatus;
                        setForwardedMiddlewareContext(
                          req,
                          devForwardedMiddlewareContextKey,
                          JSON.stringify({
                            h: mwCtxEntries,
                            s: mwStatus ?? null,
                            r: result.rewriteUrl ?? null,
                            b: result.rewriteHadBasePath ?? null,
                          }),
                        );
                      }

                      return result as unknown as MiddlewareResult;
                    }
                  : null;

              // Pre-compute page routes so matchPageRoute can be sync (required by PagesPipelineDeps type).
              const devPageRoutes = await pagesRouter(
                pagesDir,
                nextConfig?.pageExtensions,
                fileMatcher,
              );
              let devApiRoutesPromise: ReturnType<typeof apiRouter> | null = null;
              const getDevApiRoutes = () =>
                (devApiRoutesPromise ??= apiRouter(
                  pagesDir,
                  nextConfig?.pageExtensions,
                  fileMatcher,
                ));
              let devAppRoutesPromise: ReturnType<typeof appRouter> | null = null;
              const getDevAppRoutes = () =>
                (devAppRoutesPromise ??=
                  hasAppDir && appDir
                    ? appRouter(appDir, nextConfig?.pageExtensions, fileMatcher)
                    : Promise.resolve([]));
              const classifyDevPageRoute = (
                route: (typeof devPageRoutes)[number],
              ): "static" | "server" | "none" => classifyDevPageFile(route.filePath);

              const pipelineDeps: PagesPipelineDeps = {
                assetPrefix: nextConfig?.assetPrefix,
                basePath: bp,
                trailingSlash: nextConfig?.trailingSlash ?? false,
                skipTrailingSlashRedirect: nextConfig?.skipTrailingSlashRedirect ?? false,
                i18nConfig: nextConfig?.i18n ?? null,
                configRedirects: nextConfig?.redirects ?? [],
                configRewrites: nextConfig?.rewrites ?? {
                  beforeFiles: [],
                  afterFiles: [],
                  fallback: [],
                },
                configHeaders: nextConfig?.headers ?? [],
                // Vite strips basePath before our middleware sees the request;
                // dev-base-path.ts marks the requests that arrived outside it.
                hadBasePath: !req.__vinextOutsideBasePath,
                isDataReq,
                isDataRequest,
                hasMiddleware: capturedMiddlewarePath !== null,
                dataNotFoundResponse,
                // Raw query so redirect Locations aren't re-encoded by URL parsing.
                rawSearch: url.includes("?") ? url.slice(url.indexOf("?")) : "",
                configMatchPathname,
                // The pre-Vite URL still carries the basePath.
                restoreLocaleRootTrailingSlash: shouldRestoreLocaleRootTrailingSlash(
                  canonicalOriginalUrl.split("?")[0],
                  nextConfig ?? {},
                ),
                runMiddleware: devRunMiddlewareAdapter,
                // Treat App route handlers as an API filesystem match too. The
                // pipeline may then emit an API intent instead of continuing
                // through fallback rewrites. This only answers whether an API
                // route exists; the adapter's precedence check below still
                // decides whether Pages or App owns overlapping matches.
                matchApiRoute: async (apiUrl) => {
                  const devApiRoutes = await getDevApiRoutes();
                  const pagesMatch = matchRoute(apiUrl, devApiRoutes);
                  if (pagesMatch) return pagesMatch;
                  const devAppRoutes = await getDevAppRoutes();
                  return matchAppRoute(apiUrl, devAppRoutes);
                },
                matchPageRoute: (resolvedPathname, request, excludedPatterns) => {
                  const routeUrl = nextConfig?.i18n
                    ? resolvePagesI18nRequest(
                        resolvedPathname,
                        nextConfig.i18n,
                        request.headers,
                        getUrlHostname(request.url),
                        bp,
                        nextConfig.trailingSlash ?? false,
                      ).url
                    : resolvedPathname;
                  const m = excludedPatterns
                    ? matchRouteWithTrieRawPathnameExcluding(
                        routeUrl,
                        devPageRoutes,
                        excludedPatterns,
                      )
                    : matchRoute(routeUrl, devPageRoutes);
                  return m
                    ? {
                        route: {
                          dataKind: classifyDevPageRoute(m.route),
                          isDynamic: m.route.isDynamic,
                          pattern: m.route.pattern,
                        },
                      }
                    : null;
                },
                // Dev adapter: forward body from the Node req when proxying
                // external rewrite targets. The pipeline's webRequest is
                // body-less; this override builds a proper request using the
                // pipeline's current headers (post-middleware) + Node req body.
                proxyExternal: async (currentRequest: Request, externalUrl: string) => {
                  // fetch() can't send TRACE; proxyExternalRequest answers
                  // its stand-in with 405.
                  const externalMethod = toFetchRequestMethod(req.method) ?? "GET";
                  const hasBody = externalMethod !== "GET" && externalMethod !== "HEAD";
                  const externalInit: RequestInit & { duplex?: string } = {
                    method: externalMethod,
                    // Use the pipeline's current request headers (post-middleware)
                    headers: currentRequest.headers,
                    signal: currentRequest.signal,
                  };
                  if (hasBody) {
                    const { Readable } = await import("node:stream");
                    externalInit.body = Readable.toWeb(req) as ReadableStream;
                    externalInit.duplex = "half";
                  }
                  const reqWithBody = new Request(new URL(url, requestOrigin), externalInit);
                  return proxyExternalRequest(reqWithBody, externalUrl);
                },
                serveFilesystemRoute: async (
                  requestPathname,
                  stagedHeaders,
                  phase,
                  resolvedUrl,
                  _request,
                  resolvedPathnameHasBasePath,
                ) => {
                  // Next.js resolves middleware and beforeFiles rewrites before
                  // dispatching the built-in image endpoint, which it serves
                  // only under the basePath.
                  if (resolvedPathnameHasBasePath && isImageOptimizationPath(requestPathname)) {
                    const imageRequestUrl = new URL(resolvedUrl, requestOrigin);
                    const allowedWidths = [
                      ...(nextConfig.images?.deviceSizes ?? DEFAULT_DEVICE_SIZES),
                      ...(nextConfig.images?.imageSizes ?? DEFAULT_IMAGE_SIZES),
                    ];
                    const encodedLocation = resolveDevImageRedirect(
                      imageRequestUrl,
                      allowedWidths,
                      nextConfig.images?.qualities,
                      {
                        isDev: true,
                        remote: {
                          remotePatterns: nextConfig.images?.remotePatterns,
                          domains: nextConfig.images?.domains,
                        },
                      },
                    );
                    return encodedLocation
                      ? new Response(null, {
                          status: 302,
                          headers: { Location: encodedLocation },
                        })
                      : new Response("Invalid image optimization parameters", { status: 400 });
                  }
                  const isRetrievalMethod = req.method === "GET" || req.method === "HEAD";
                  // Like Next.js, nothing in the filesystem resolves for a
                  // rewrite destination outside the basePath.
                  if (
                    !resolvedPathnameHasBasePath ||
                    (phase === "direct" && isRetrievalMethod) ||
                    requestPathname === "/" ||
                    requestPathname === "/api" ||
                    requestPathname.startsWith("/api/")
                  ) {
                    return false;
                  }
                  if (!isRetrievalMethod) {
                    // The pipeline pathname is still URL-encoded.
                    return isExistingDevPublicFile(normalizePathnameForRouteMatch(requestPathname))
                      ? methodNotAllowedResponse("GET, HEAD")
                      : false;
                  }
                  return serveRewrittenViteFilesystemRoute(
                    req,
                    res,
                    requestPathname,
                    stagedHeaders,
                  );
                },
                // handleApi and renderPage are omitted — pipeline emits intents
              };

              const handlePipelineResult = async (
                pipelineResult: PagesPipelineResult,
              ): Promise<void> => {
                if (pipelineResult.type === "response") {
                  await writeWebResponseToNodeRes(res, pipelineResult.response);
                  return;
                }

                if (pipelineResult.type === "next") {
                  return next();
                }

                // `handled` means an adapter wrote the response directly, including
                // Vite's filesystem middleware for rewritten public/static files.
                if (pipelineResult.type === "handled") {
                  return;
                }

                // For render/api intents: flush staged middleware headers and
                // apply request header mutations before calling SSR/API handlers.
                const forEachStagedHeader = (visit: (key: string, value: string) => void) => {
                  for (const [key, value] of Object.entries(pipelineResult.stagedHeaders)) {
                    if (Array.isArray(value)) {
                      for (const item of value) visit(key, item);
                    } else {
                      visit(key, value);
                    }
                  }
                };

                const flushStagedHeaders = () => {
                  // Keep `x-middleware-set-cookie` in the staged record (the App
                  // plugin still reads it for same-render cookies) but do not
                  // append that internal copy onto the client response.
                  forEachStagedHeader((key, value) => {
                    if (isMiddlewareSetCookieHeader(key)) return;
                    res.appendHeader(key, value);
                  });
                };
                const { middlewareSetCookies } = pipelineResult;

                // Apply post-middleware request headers to req.headers so the
                // SSR/API handler sees middleware-modified cookies/headers.
                const flushRequestHeaders = () => {
                  applyRequestHeadersToNodeRequest(pipelineResult.requestHeaders);
                };

                const forwardInternalApiRewriteToApp = (apiUrl: string) => {
                  const responseHeaders: [string, string][] = [];
                  forEachStagedHeader((key, value) => responseHeaders.push([key, value]));
                  const requestHeaders = new Headers();
                  encodeMiddlewareRequestHeaders(requestHeaders, pipelineResult.requestHeaders);

                  // The Pages pipeline already ran middleware and evaluated the
                  // fallback rule against its request-header overrides. Carry
                  // both pieces of state into the App RSC plugin: reapplying the
                  // rule from the original request can lose its has/missing
                  // match, while mutating req.url would lose the public URL that
                  // App route handlers expose through request.url.
                  flushRequestHeaders();
                  setForwardedMiddlewareContext(
                    req,
                    devForwardedMiddlewareContextKey,
                    JSON.stringify({
                      h: responseHeaders,
                      q: [...requestHeaders],
                      s: pipelineResult.middlewareStatus ?? null,
                      r: apiUrl,
                    }),
                  );
                };

                if (pipelineResult.type === "api") {
                  const devApiRoutes = await getDevApiRoutes();
                  // Only flush staged middleware headers / mutate req.headers when a
                  // pages API route actually matches — mirroring the original
                  // `if (apiMatch)` gate. On a miss we must NOT touch res or req.headers
                  // before falling through to next(): an unconditional flushRequestHeaders()
                  // deletes all req.headers and repopulates them from the body-less pipeline
                  // request, wiping the hybrid app+pages middleware context
                  // (VINEXT_MW_CTX_HEADER) that the app RSC plugin reads.
                  const apiMatch = matchRoute(pipelineResult.apiUrl, devApiRoutes);
                  if (apiMatch && hasAppDir && appDir) {
                    const devAppRoutes = await getDevAppRoutes();
                    const appMatch = matchAppRoute(pipelineResult.apiUrl, devAppRoutes);
                    if (
                      appMatch &&
                      !pagesRouteHasPriorityOverAppRoute(apiMatch.route, appMatch.route)
                    ) {
                      return next();
                    }
                  }
                  if (apiMatch) {
                    flushStagedHeaders();
                    flushRequestHeaders();
                    if (pipelineResult.middlewareStatus !== undefined) {
                      req.__vinextMiddlewareStatus = pipelineResult.middlewareStatus;
                    }
                  }
                  const handled = await handleApiRoute(
                    getPagesRunner(),
                    req,
                    res,
                    pipelineResult.apiUrl,
                    devApiRoutes,
                    {
                      basePath: nextConfig?.basePath,
                      i18n: nextConfig?.i18n,
                      trustedRevalidateOrigin: getTrustedDevRevalidateOrigin(),
                      allowedRevalidateHeaderKeys: nextConfig?.allowedRevalidateHeaderKeys,
                      trailingSlash: nextConfig?.trailingSlash,
                      skipTrailingSlashRedirect: nextConfig?.skipTrailingSlashRedirect,
                      middlewareSetCookies,
                      requestPathname: originalUrlHadBasePath
                        ? restoreBasePath(routeUrl.split("?")[0], bp)
                        : routeUrl.split("?")[0],
                    },
                  );
                  if (handled) return;

                  // No API route matched — if app dir exists, let the RSC plugin handle it
                  // (app/api/* route handlers live there). Otherwise hard-404.
                  if (hasAppDir) {
                    // Only a next.config rewrite should override App's route
                    // resolution. Locale stripping is API lookup normalization,
                    // not an internal rewrite to forward to the RSC plugin.
                    if (pipelineResult.configRewriteFired) {
                      forwardInternalApiRewriteToApp(pipelineResult.apiUrl);
                    }
                    return next();
                  }

                  res.statusCode = 404;
                  res.end("404 - API route not found");
                  return;
                }

                // pipelineResult.type === "render"
                {
                  const routes = await pagesRouter(
                    pagesDir,
                    nextConfig?.pageExtensions,
                    fileMatcher,
                  );
                  // Hybrid app+pages dev: if the resolved URL matches no pages route
                  // and an app/ dir exists, defer to the RSC plugin (app routes live
                  // there). If both routers match, apply Next.js's merged route
                  // precedence before choosing which plugin owns the request.
                  const resolvedPathname = pipelineResult.resolvedUrl
                    .split("#", 1)[0]
                    .split("?", 1)[0];
                  // Routes a `fallback: false` page rejected stay out of the match.
                  const noFallbackRoutes = pipelineResult.renderOptions?.noFallbackRoutes;
                  const renderMatch = noFallbackRoutes?.length
                    ? matchRouteWithTrieRawPathnameExcluding(
                        resolvedPathname,
                        routes,
                        new Set(noFallbackRoutes),
                      )
                    : matchRoute(resolvedPathname, routes);
                  if (hasAppDir && appDir) {
                    if (!renderMatch) {
                      return next();
                    }
                    const appRoutes = await appRouter(
                      appDir,
                      nextConfig?.pageExtensions,
                      fileMatcher,
                    );
                    const appMatch = matchAppRoute(resolvedPathname, appRoutes);
                    if (
                      appMatch &&
                      !pagesRouteHasPriorityOverAppRoute(renderMatch.route, appMatch.route)
                    ) {
                      return next();
                    }
                  }
                  // Hybrid requests have already been handed to App routing above.
                  // Only an unmatched resolved static path gets the canonical 404.
                  if (
                    !renderMatch &&
                    isNextStaticPath(
                      resolvedPathname,
                      "",
                      assetPrefixPathname(nextConfig?.assetPrefix ?? ""),
                    )
                  ) {
                    const headers = new Headers();
                    forEachStagedHeader((key, value) => headers.append(key, value));
                    await writeWebResponseToNodeRes(res, notFoundStaticAssetResponse(headers));
                    return;
                  }
                  if (!cachedSSRHandler || cachedSSRHandler.routes !== routes) {
                    cachedSSRHandler = {
                      routes,
                      handler: createSSRHandler(
                        server,
                        getPagesRunner(),
                        routes,
                        pagesDir,
                        nextConfig?.i18n,
                        fileMatcher,
                        nextConfig?.basePath ?? "",
                        nextConfig?.trailingSlash ?? false,
                        middlewarePath !== null,
                        (nextConfig?.rewrites.beforeFiles.length ?? 0) > 0 ||
                          (nextConfig?.rewrites.afterFiles.length ?? 0) > 0 ||
                          (nextConfig?.rewrites.fallback.length ?? 0) > 0,
                        nextConfig?.clientTraceMetadata,
                        nextConfig?.htmlLimitedBots,
                        nextConfig?.reactStrictMode === true,
                        nextConfig?.expireTime,
                        nextConfig?.crossOrigin,
                        devBuildId,
                        middlewarePath
                          ? compileClientMiddlewareMatchers(
                              extractMiddlewareMatcherConfig(middlewarePath),
                            )
                          : undefined,
                        classifyDevPageRoute,
                        (files) => {
                          const environment = server.environments["ssr"];
                          if (!environment) return Promise.resolve(null);
                          // No module has loaded a font, so none is any page's:
                          // skip the walk on each request.
                          if (fontOwnerKeys.size === 0) return Promise.resolve([]);
                          return collectDevPagesFontOwners(environment, files, {
                            canonicalizeModuleId: canonicalize,
                            isOwner: (id) => fontOwnerKeys.has(fontOwnerKey(root, id)),
                            ownerKey: (id) => fontOwnerKey(root, id),
                          });
                        },
                      ),
                    };
                  }
                  const resumeAfterNoFallback = pipelineResult.resumeAfterNoFallback;
                  // Values other connect middleware set before the staged
                  // headers, which a resumed result keeps. Copied, because
                  // appendHeader() grows a stored array in place.
                  const headersBeforeFlush = resumeAfterNoFallback
                    ? Object.keys(pipelineResult.stagedHeaders).map((key) => {
                        const value = res.getHeader(key);
                        return [key, Array.isArray(value) ? [...value] : value] as const;
                      })
                    : undefined;
                  // A hybrid app hands a rejected path to the RSC plugin, which
                  // reads the request as middleware left it.
                  const requestBeforeFlush =
                    resumeAfterNoFallback && hasAppDir
                      ? {
                          headers: { ...req.headers },
                          middlewareStatus: req.__vinextMiddlewareStatus,
                          rawHeaders: [...req.rawHeaders],
                          url: req.url,
                        }
                      : undefined;
                  // Like Next.js, keep middleware cookies when getServerSideProps
                  // replaces Set-Cookie on the shared response. Patch after the
                  // flush: appendHeader() goes through setHeader().
                  flushStagedHeaders();
                  patchSetHeaderWithCookieSupport(res, middlewareSetCookies);
                  flushRequestHeaders();
                  if (pipelineResult.middlewareStatus !== undefined) {
                    req.__vinextMiddlewareStatus = pipelineResult.middlewareStatus;
                  }
                  // Update req.url to the resolved URL so SSR sees the post-mw path
                  req.url = pipelineResult.resolvedUrl;
                  await cachedSSRHandler.handler(
                    req,
                    res,
                    pipelineResult.resolvedUrl,
                    req.__vinextMiddlewareStatus,
                    pipelineResult.isDataReq,
                    originalRequestUrl,
                    {
                      excludedPatterns: pipelineResult.renderOptions?.noFallbackRoutes,
                      resume: resumeAfterNoFallback
                        ? async (pattern) => {
                            // The next result flushes its own headers, and
                            // may answer before this returns. The restore
                            // skips the middleware-cookie merge: merging would
                            // put the flushed middleware cookies back ahead of
                            // the earlier values, and the next flush would add
                            // them again.
                            for (const [key, value] of headersBeforeFlush ?? []) {
                              if (value === undefined) res.removeHeader(key);
                              else setHeaderWithoutCookieMerge(res, key, value);
                            }
                            if (requestBeforeFlush) {
                              // The next matching route may belong to either
                              // router, so App routing goes on from here, as
                              // in production: its Pages bridge renders the
                              // rejecting page again and skips it.
                              for (const key of Object.keys(req.headers)) delete req.headers[key];
                              Object.assign(req.headers, requestBeforeFlush.headers);
                              req.rawHeaders.splice(
                                0,
                                req.rawHeaders.length,
                                ...requestBeforeFlush.rawHeaders,
                              );
                              req.__vinextMiddlewareStatus = requestBeforeFlush.middlewareStatus;
                              req.url = requestBeforeFlush.url;
                              // The rejecting page no longer owns the request,
                              // even when an App route answers without the
                              // bridge rendering that page again.
                              resetFrameworkRequestRoute();
                              await next();
                              return true;
                            }
                            const resumed = await resumeAfterNoFallback(pattern);
                            if (!resumed) {
                              flushStagedHeaders();
                              return false;
                            }
                            await handlePipelineResult(resumed);
                            return true;
                          }
                        : undefined,
                    },
                  );
                }
              };
              await handlePipelineResult(await runPagesRequest(webRequest, pipelineDeps));
            } catch (e) {
              return next(e);
            }
          };

          handlePagesMiddleware = async (req, res, next): Promise<void> => {
            const url = req.url ?? "/";

            // If no pages directory, skip this middleware entirely
            // (app router is handled by @vitejs/plugin-rsc's built-in middleware)
            if (!hasPagesDir) return next();

            // Skip Vite internal requests and static files
            if (
              url.startsWith("/@") ||
              url.startsWith("/__vite") ||
              url.startsWith("/node_modules")
            ) {
              return next();
            }

            // The Cloudflare dev proxy owns request execution and tracing in
            // workerd. Do not create a second Node-side request root here.
            if (hasCloudflarePlugin) return next();

            const receivedAt = getRequestReceivedTime();
            await pagesInstrumentationReady;
            const traceHeaders = new Headers();
            for (const [name, value] of Object.entries(req.headers)) {
              if (value === undefined || name.startsWith(":")) continue;
              traceHeaders.set(name, Array.isArray(value) ? value.join(", ") : value);
            }

            // The Pages handler reads the Node request itself: give it the real
            // method back, and the Fetch stand-in if the request falls through.
            const fetchMethod = req.method;
            if (fetchMethod) req.method = fromFetchRequestMethod(fetchMethod);

            const continueRequest = (error?: unknown): Promise<void> =>
              new Promise((resolve, reject) => {
                const finish = () => {
                  res.off("finish", finish);
                  res.off("close", finish);
                  res.off("error", fail);
                  resolve();
                };
                const fail = (responseError: unknown) => {
                  res.off("finish", finish);
                  res.off("close", finish);
                  res.off("error", fail);
                  reject(responseError);
                };
                res.once("finish", finish);
                res.once("close", finish);
                res.once("error", fail);
                try {
                  req.method = fetchMethod;
                  next(error);
                  if (res.writableFinished || res.destroyed) finish();
                } catch (nextError) {
                  fail(nextError);
                }
              });

            return traceFrameworkRequest({
              receivedAt,
              callback: () => handlePagesRequest(req, res, continueRequest),
              getStatus: () => res.statusCode,
              headers: traceHeaders,
              method: req.method ?? "GET",
              target: url,
            });
          };

          server.middlewares.use((req, res, next) => {
            void handlePagesMiddleware!(req, res, next).catch(next);
          });
        };
      },
    },
    {
      name: "vinext:validate-middleware-exports",
      enforce: "pre",
      transform: {
        filter: { id: { exclude: VIRTUAL_MODULE_ID_RE } },
        handler(code, id) {
          if (!middlewarePath) return null;
          const modulePath = stripViteModuleQuery(id);
          if (canonicalizePageTransformPath(modulePath) !== canonicalMiddlewarePath) return null;
          const isBuild = this.environment?.config?.command === "build";
          try {
            validateMiddlewareModuleExports(
              code,
              modulePath,
              middlewarePath,
              isProxyFile(middlewarePath),
              isBuild,
            );
          } catch (error) {
            // Printed unindented in builds, as `next build` prints the
            // Turbopack issue: Vite's CLI indents every line of the error a
            // plugin throws, so test/e2e/app-dir/proxy-missing-export and
            // proxy-runtime never found the message (build/build-error-report.ts).
            if (isBuild && error instanceof Error) throw reportNextBuildError(error);
            throw error;
          }
          return null;
        },
      },
    },
    // Like Next.js's server compiler (empty_gsp.rs, applied to server modules
    // in next-core/src/next_server/transforms.rs:164), an app page, layout or
    // default that exports `generateStaticParams` gets a factory for the empty
    // result error, anchored at its code. It reads the source before other
    // transforms, so the anchor's position is the file's own. As in Next.js,
    // only under Cache Components (chain_transforms.rs:362-376), the only mode
    // whose empty result is an error.
    {
      name: "vinext:empty-generate-static-params",
      enforce: "pre",
      transform: {
        filter: {
          id: { exclude: [VIRTUAL_MODULE_ID_RE, MDX_MODULE_ID_RE] },
          code: GENERATE_STATIC_PARAMS_CANDIDATE_RE,
        },
        handler(code, id) {
          if (!hasAppDir || this.environment.config.consumer === "client") return null;
          if (nextConfig?.cacheComponents !== true) return null;
          const modulePath = stripViteModuleQuery(id);
          if (!isPathInside(appDir, modulePath)) return null;
          if (
            !fileMatcher.isAppRouterPage(modulePath) &&
            !fileMatcher.isAppLayoutFile(modulePath) &&
            !fileMatcher.isAppDefaultFile(modulePath)
          ) {
            return null;
          }
          return omitUnusedBuildSourcemap(
            this.environment,
            injectEmptyGenerateStaticParamsErrorFactory(code, modulePath),
          );
        },
      },
    },
    // Next.js rejects an invalid segment `revalidate` while collecting page
    // data in `next build` and while rendering in dev. Static values are
    // checked here, so both a build and the dev server report them. Scripts
    // are read before other transforms; MDX pages after an MDX plugin
    // (vinext's own or the user's) has compiled them.
    {
      name: "vinext:validate-app-segment-revalidate",
      enforce: "pre",
      transform: {
        filter: {
          id: { exclude: [VIRTUAL_MODULE_ID_RE, MDX_MODULE_ID_RE] },
          code: REVALIDATE_EXPORT_CANDIDATE_RE,
        },
        async handler(code, id) {
          await validateAppSegmentRevalidateModule(code, id, this.environment.config.command);
          return null;
        },
      },
    },
    {
      name: "vinext:validate-app-segment-revalidate-mdx",
      transform: {
        order: "post",
        filter: {
          id: { include: MDX_MODULE_ID_RE, exclude: VIRTUAL_MODULE_ID_RE },
          code: REVALIDATE_EXPORT_CANDIDATE_RE,
        },
        async handler(code, id) {
          await validateAppSegmentRevalidateModule(code, id, this.environment.config.command);
          return null;
        },
      },
    },
    // Next.js rejects `export * from "..."` when compiling Pages Router files
    // for the client. API routes have no client compilation, so they are
    // excluded here along with virtual and non-page modules.
    {
      name: "vinext:validate-page-exports",
      transform: {
        filter: {
          id: { exclude: VIRTUAL_MODULE_ID_RE },
          code: EXPORT_ALL_CANDIDATE_FILTER,
        },
        handler(code, id) {
          if (this.environment?.name !== "client") return null;
          if (!hasPagesDir || !hasExportAllCandidate(code)) {
            return null;
          }
          const modulePath = stripViteModuleQuery(id);
          if (!isWithinPagesDirectory(modulePath)) return null;
          const canonicalId = canonicalizePageTransformPath(modulePath);
          if (!isWithinPagesDirectory(canonicalId)) return null;
          if (!fileMatcher.isPageFile(canonicalId)) return null;
          if (isApiPage(canonicalId)) return null;
          validatePageExports(code);
          return null;
        },
      },
    },
    // Next.js rejects metadata and generateStaticParams exports from App
    // Router page, layout and route files marked "use client".
    // Runs before @vitejs/plugin-rsc replaces such a module with client
    // references in the rsc environment, which loads every one of them.
    {
      name: "vinext:validate-app-client-entry-exports",
      enforce: "pre",
      transform: {
        filter: {
          id: { exclude: VIRTUAL_MODULE_ID_RE },
          code: /use client/,
        },
        async handler(code, id) {
          if (this.environment?.name !== "rsc" || !hasAppDir) return null;
          if (!APP_CLIENT_ENTRY_EXPORT_CANDIDATE_RE.test(code)) return null;
          const canonicalId = canonicalizePageTransformPath(stripViteModuleQuery(id));
          const inAppDir = isPathInside(canonicalAppDir, canonicalId);
          if (!inAppDir && canonicalId.includes("/node_modules/")) return null;
          // Vite loads a file symlinked into app/ by its target path. Next.js
          // reads static info by the path in app/, for its route entries, but
          // checks metadata in any page, layout or route module it compiles,
          // by the target's file name. A page or route module in app/ compiles
          // when imported, and a layout only above a page.
          const staticInfo = (await getAppEntryTargets()).has(canonicalId);
          const metadata = staticInfo
            ? fileMatcher.isAppRouterPage(canonicalId) || fileMatcher.isAppLayoutFile(canonicalId)
            : inAppDir && fileMatcher.isAppRouterPage(canonicalId);
          if (!metadata && !staticInfo) return null;
          // Earlier transforms (JSX in `.js` files) may have reformatted the
          // code.
          let source = code;
          try {
            source = fs.readFileSync(canonicalId, "utf8");
          } catch {}
          validateAppClientEntryExports(code, canonicalId, source, { metadata, staticInfo });
          return null;
        },
      },
    },
    // Strip server-only data-fetching exports (getServerSideProps, getStaticProps,
    // getStaticPaths) from page modules in the client bundle. These functions
    // often import server-only modules (database drivers, fs, etc.) that would
    // break or bloat the client bundle. Next.js does this via an SWC transform
    // (next-ssg-transform); we use Vite's oxc parser + MagicString.
    //
    // Only applies to client builds (not SSR) and only to files under the
    // pages/ directory.
    {
      name: "vinext:strip-server-exports",
      transform: {
        filter: {
          id: { exclude: VIRTUAL_MODULE_ID_RE },
          code: /getServerSideProps|getStaticProps|getStaticPaths|unstable_getServerProps|unstable_getServerSideProps|unstable_getStaticProps|unstable_getStaticPaths/,
        },
        handler(code, id) {
          if (this.environment?.name !== "client") return null;
          if (!hasPagesDir) return null;
          // Only transform files under the pages/ directory
          const modulePath = stripViteModuleQuery(id);
          if (!isWithinPagesDirectory(modulePath)) return null;
          const canonicalId = canonicalizePageTransformPath(modulePath);
          if (!isWithinPagesDirectory(canonicalId)) return null;
          if (!fileMatcher.isPageFile(canonicalId)) return null;
          // Skip API routes only. Next.js runs next-ssg-transform on every
          // file under pages/ (`isPageFile = filename.startsWith(pagesDir)` in
          // build/webpack/loaders/next-swc-loader.ts), so data
          // exports in _app and _error are stripped from the client like a
          // page's.
          if (isApiPage(canonicalId)) return null;

          // stripServerExports returns { code, map }; thread the map through so
          // line shifts from removed exports stay debuggable in client builds.
          return stripServerExports(code);
        },
      },
    },
    // Match Next.js's server-only boundary for browser/client graphs. This
    // must run after the Pages data-export transform so a valid
    // `export { getServerSideProps } from "./server"` boundary is removed
    // before the browser graph resolves and validates the server module.
    //
    // Ported behavior from Next.js:
    // test/development/acceptance/server-component-compiler-errors-in-pages.test.ts
    // packages/next/src/build/webpack-config.ts (server-only/client-only layers)
    {
      name: "vinext:validate-server-only-client-imports",
      // Pages-only client graphs are guarded at resolution, as in Next.js, so
      // every specifier form (static, dynamic, re-export, require) and file
      // type is caught before the no-op `server-only` alias applies, and the
      // importing module itself fails. Pages data exports are stripped before
      // their imports resolve.
      resolveId: {
        order: "pre",
        filter: { id: SERVER_ONLY_SPECIFIER_RE },
        handler(_source, importer) {
          const environment = this.environment;
          if (environment?.name !== "client" || hasAppDir) return null;
          // Vite's dev dependency scan also resolves imports of untransformed
          // sources, including stripped data exports, whose importers never
          // enter the client module graph. Those resolve to a virtual module
          // that fails only if it is ever loaded; the scan never loads it.
          if (
            environment.mode === "dev" &&
            !(importer && environment.moduleGraph.getModuleById(importer))
          ) {
            return {
              id: INVALID_SERVER_ONLY_ID_PREFIX + (importer ?? ""),
              moduleSideEffects: true,
            };
          }
          throw createServerOnlyClientImportError(importer);
        },
      },
      load: {
        filter: { id: INVALID_SERVER_ONLY_ID_RE },
        handler(id) {
          throw createServerOnlyClientImportError(id.slice(INVALID_SERVER_ONLY_ID_PREFIX.length));
        },
      },
      transform: {
        filter: {
          id: {
            include: /\.(tsx?|jsx?|mjs)$/,
            exclude: VIRTUAL_MODULE_ID_RE,
          },
          code: "server-only",
        },
        handler(code, id) {
          if (this.environment?.name !== "client" || !hasAppDir) return null;
          // @vitejs/plugin-rsc replaces a "use server" module in the client
          // graph with server reference proxies, so its server-only imports
          // never reach the browser. Pages-only builds have no such transform,
          // which is why they are guarded at resolution above instead.
          if (getLeadingReactDirective(code) === "use server") return null;
          // vinext:use-cache-callable does the same for "use cache" modules
          // outside node_modules. Next.js skips both directives too
          // (react_server_components.rs, `directive != UseServer && != UseCache`
          // before `assert_client_graph`). Classify them exactly as the cache
          // transform does.
          if (!NODE_MODULES_PATH_RE.test(id) && code.includes("use cache")) {
            try {
              if (findModuleUseCacheDirective(parseProgram(code))) return null;
            } catch {
              // Unparsable code or an invalid cache directive is not proxied.
            }
          }
          if (!hasServerOnlyMarkerImport(code)) return null;

          throw new Error(
            `You're importing a module that depends on "server-only". This API is only available in Server Components in the App Router, but this module is reachable from a client bundle.`,
          );
        },
      },
    },
    // Match Next.js' compile error for request and cache APIs imported by
    // client-layer modules: those under a "use client" boundary and Pages
    // Router pages (`assert_client_graph` in react_server_components.rs). Runs
    // after the Pages data-export transform for the same reason as the
    // server-only check above.
    createClientGraphServerApisPlugin({
      getAppDir: () => (hasAppDir ? canonicalize(appDir) : null),
      getPagesPages: getPagesClientRoots,
      pagesEntryIds: [RESOLVED_SERVER_ENTRY, RESOLVED_PAGES_RESPONSE_ENTRY],
      isPagesDevEnvironment: (environment) => pagesDevEnvironments.has(environment),
    }),
    // Like next build and next dev (webpack and Turbopack), a Sass file
    // compiled when no Sass implementation Vite can load (`sass-embedded` or
    // `sass`) is installed fails with Next's install message rather than
    // Vite's preprocessor error.
    (() => {
      const sassInstalled = createSassInstallGate(() => isSassInstalled(root));
      return {
        name: "vinext:sass-install-check",
        enforce: "pre",
        transform: {
          filter: { id: { include: SASS_MODULE_ID_RE, exclude: SASS_MODULE_EXCLUDED_ID_RE } },
          async handler(_code, id) {
            if (await sassInstalled()) return null;
            this.error(sassNotInstalledMessage(root, stripViteModuleQuery(id)));
          },
        },
      } satisfies Plugin;
    })(),
    // Strip console.* calls from the client bundle when compiler.removeConsole
    // is enabled in next.config. Inspired by Next.js's SWC remove_console transform.
    // NOTE: Next.js applies this to both client and server (set in
    // getBaseSWCOptions, which feeds both isServer:true and isServer:false
    // configs); vinext scopes it to client-only so server-side console logging
    // remains available for debugging. Tracked as a known parity gap.
    // Production-only — Next.js documents removeConsole as a production-build
    // feature, and stripping logs in dev would silently hide debugging output.
    {
      name: "vinext:remove-console",
      apply: "build",
      transform: {
        // Only match source files, not node_modules or virtual modules
        filter: {
          id: {
            include: /\.(tsx?|jsx?|mjs)$/,
            exclude: /\/node_modules\//,
          },
          code: /\bconsole\b/,
        },
        handler(code) {
          const ssr = this.environment?.name !== "client";
          if (ssr) return null;
          if (!nextConfig.removeConsole) return null;

          // removeConsoleCalls returns { code, map }; thread the map through so
          // stripped console calls don't desync client-build sourcemaps.
          return removeConsoleCalls(code, nextConfig.removeConsole);
        },
      },
    },
    // Consumer-scoped built-ins shared by every Vite environment. Next.js
    // compiles `process.browser` to true for browser code and false for every
    // server target. Keep it beside the existing `typeof window` define so
    // RSC, SSR, Workers, and the client cannot drift onto separate policies.
    // Optimized dependencies use a separate Rolldown pipeline, so mirror
    // `process.browser` into that pipeline for both client and server deps.
    {
      name: "vinext:typeof-window",
      configEnvironment(_name, environment) {
        const isClient = environment.consumer === "client";
        const processBrowser = isClient ? "true" : "false";
        const define: Record<string, string> = {
          "process.browser": processBrowser,
        };
        if (useNativeTypeofWindowFolding) {
          define["typeof window"] = isClient ? '"object"' : '"undefined"';
        }
        return {
          define,
          optimizeDeps: {
            rolldownOptions: {
              transform: { define: { "process.browser": processBrowser } },
            },
          },
        };
      },
    },
    // Toolchains before Vite 8.1.4 / Rolldown 1.1.4 can run native define
    // folding too late to prune dead imports, so retain the custom fold for
    // every build. Newer toolchains only need it for plugin-RSC's write-less
    // analysis builds, which replace modules with lexer-discovered imports
    // before native folding runs.
    {
      name: "vinext:typeof-window-scan",
      apply(_config, environment) {
        return !useNativeTypeofWindowFolding || environment.command === "build";
      },
      enforce: "post",
      transform: {
        filter: { code: consumerEnvironmentConditionFilter },
        handler(code, id) {
          const scansImports = this.environment.config.build.write === false;
          // Scans keep only import specifiers, which folding can change only by
          // pruning a dynamic or phase import, or import.meta.glob. Only skip
          // the fold when native define folding still covers write-less builds
          // that are not plugin-RSC scans; Vite's define transform does not
          // run for unbundled client environments.
          const skipsUnobservableFold =
            scansImports && useNativeTypeofWindowFolding && this.environment.config.isBundled;
          if (skipsUnobservableFold && !mayFoldChangeScannedImports(code)) return null;
          const replaceTypeofWindow = !useNativeTypeofWindowFolding || scansImports;
          const replaceProcessBrowser = scansImports;
          if (!replaceTypeofWindow && !replaceProcessBrowser) return null;
          const cacheDir = `${toSlash(this.environment.config.cacheDir).replace(/\/$/, "")}/`;
          if (toSlash(id).startsWith(cacheDir)) return null;

          const typeofWindow = getTypeofWindowReplacement(this.environment);
          const processBrowser = this.environment.config.consumer === "client";
          const variant = `${replaceTypeofWindow ? typeofWindow : "-"}:${
            replaceProcessBrowser ? processBrowser : "-"
          }:${skipsUnobservableFold ? "gated" : "full"}`;
          const replacements = {
            ...(replaceTypeofWindow ? { typeofWindow } : {}),
            ...(replaceProcessBrowser ? { processBrowser } : {}),
            pruneUnreachableImports: scansImports,
            onlyIfScannedImportsChange: skipsUnobservableFold,
          };
          // Gate on the main thread so only modules that will be parsed can
          // be sent to a transform worker.
          if (!mayReplaceConsumerEnvironmentConditions(code, replacements)) return null;
          const environment = this.environment;
          return mapMaybePromise(
            cachedConsumerConditionTransform(id, code, variant, () =>
              runPureTransform(
                "typeof-window",
                replaceConsumerEnvironmentConditions,
                [code, replacements, id],
                { sourcemap: !buildDiscardsSourcemap(environment) },
              ),
            ),
            (result) => omitUnusedBuildSourcemap(environment, result),
          );
        },
      },
    },
    // Inject server-environment defines. Server environments receive
    // NEXT_RUNTIME + user `compiler.defineServer` entries. The universal
    // `compiler.define` map is already merged into the top-level Vite
    // `define` config above, so it applies to both client and server bundles.
    // Server-only defines MUST NOT leak into the browser bundle (they can
    // contain secrets such as the revalidate secret), so we layer them in via
    // the per-environment `define` hook, which Vite merges over the top-level
    // value for that environment only.
    //
    // Mirrors Next.js: packages/next/src/build/define-env.ts — the
    // `defineServer` entries are only added to the `nodejs` / `edge`
    // serialized define environments, never to `client`.
    {
      name: "vinext:compiler-define-server",
      configEnvironment(name, config, env) {
        if (name === "client" || config.consumer === "client") return null;

        const serverDefines: Record<string, string> = { ...nextConfig.compilerDefineServer };

        // Mirror Next.js's compile-time `process.env.NEXT_RUNTIME` constant
        // (see packages/next/src/build/define-env.ts).  This is a build-time
        // define — it is inlined at compile time and has no runtime equivalent.
        // Next.js compiles each route into its own bundle and stamps the bundle
        // with the runtime it targets ('edge' or 'nodejs').  Vinext compiles a
        // single RSC bundle that covers all routes, so we use 'nodejs' for
        // every server environment — the value that matches Vinext's Workers
        // Node.js compatibility target.  An Edge App Router route's own module
        // copies already read 'edge': vinext:app-route-runtime stamps them
        // before this define runs (cloudflare/vinext#2935).
        //
        // Without this define, `process.env.NEXT_RUNTIME` falls back to the
        // top-level `''` value set for the client bundle.  User-land code (and
        // the Next.js test fixture at
        // test/e2e/app-dir/next-after-app-deploy/app/path-prefix.js) that uses
        // `process.env.NEXT_RUNTIME` to construct revalidation paths would then
        // compute `'/nodejs'` correctly instead of `''` (issue #1365).
        serverDefines["process.env.NEXT_RUNTIME"] = JSON.stringify("nodejs");

        // Next evaluates App Page prerenders with NEXT_PHASE set to
        // phase-production-build, then evaluates ISR regeneration in the
        // production-server phase. A staged probe shares a Worker bundle with
        // ordinary requests, so defer this one value to the request-scoped
        // server-global accessor instead of baking one phase into the bundle.
        serverDefines["process.env.NEXT_PHASE"] = "globalThis.__VINEXT_NEXT_PHASE";

        // Per-build values. Builds point each define at the fixed-name leaf
        // module `vinext:build-values-module` emits; dev inlines them.
        const buildValues = getPerBuildServerValues();
        if (env.command === "build" && !env.isPreview) {
          Object.assign(serverDefines, createBuildValueDefines(buildValues));
        } else {
          for (const [key, value] of Object.entries(buildValues)) {
            serverDefines[`process.env.${key}`] = JSON.stringify(value);
          }
        }

        return { define: serverDefines };
      },
    },
    // Client-side `global` polyfill. Next.js exposes the Node-style `global`
    // alias in browser bundles: webpack via its `node.global` runtime shim,
    // Turbopack by compile-time rewriting the free `global` identifier to its
    // globalThis shortcut and folding `typeof global` to "object" (see
    // turbopack/crates/turbopack-ecmascript/src/references/mod.rs). Client
    // dependencies (e.g. use-dark-mode) read `global` directly and throw
    // `ReferenceError: global is not defined` in the browser without it.
    //
    // Mirror that with a client-environment-scoped
    // `define: { global: "globalThis" }`. In builds Vite statically rewrites
    // free `global` references (Turbopack-style); in dev it injects
    // `"global": globalThis` into the client env entry's runtime defines
    // (`__DEFINES__` in /@vite/env), which assigns `globalThis.global`
    // before user code runs — webpack-style. Either way `typeof global` is
    // "object" in the browser, matching Next.js. Server environments are
    // deliberately left alone — `global` is the real Node global there.
    //
    // Pre-bundled dependencies never go through the plugin transform
    // pipeline and dev runtime defines don't reach the optimizer, so the
    // same define is layered into the client dep optimizer
    // (rolldownOptions.transform.define / esbuildOptions.define), the same
    // channel getDepOptimizeNodeEnvOptions uses for NODE_ENV.
    {
      name: "vinext:client-global-define",
      configEnvironment(name) {
        if (name !== "client") return null;
        // A user-configured `compiler.define.global` wins — Turbopack's
        // free-var map inserts the built-in with or_insert semantics.
        if (Object.hasOwn(nextConfig.compilerDefine, "global")) return null;
        const define = { global: "globalThis" };
        return {
          define,
          optimizeDeps: { rolldownOptions: { transform: { define } } },
        };
      },
    },
    createDevWorkerImageImportsPlugin(),
    // Local image import transform:
    // When a source file imports a local image (e.g., `import hero from './hero.jpg'`),
    // this plugin transforms the default import to a StaticImageData object with
    // { src, width, height } so the next/image shim can set correct dimensions
    // on <img> tags, preventing CLS.
    //
    // Vite's default image import returns a URL string. We intercept this by
    // adding a `?vinext-meta` suffix: the original import gets the URL from Vite,
    // and we resolve the `?vinext-meta` virtual module to provide dimensions.
    {
      name: "vinext:image-imports",
      enforce: "pre",

      // Cache of image dimensions to avoid re-reading files
      _dimCache: imageImportDimCache,

      buildStart() {
        imageImportDimCache.clear();
        staticImageAssets.clear();
      },

      watchChange(id) {
        // Rolldown reports the changed file with native separators (backslashes
        // on Windows), but these caches are keyed by the forward-slash module id
        // from `load`. Normalize so the invalidation hits on Windows too.
        const key = toSlash(id);
        imageImportDimCache.delete(key);
        staticImageAssets.delete(key);
        staticImageImportsByModule.delete(key);
      },

      resolveId: {
        filter: { id: /\?vinext-(?:image-url|meta)$/ },
        handler(source, _importer) {
          if (source.endsWith("?vinext-image-url")) {
            return `\0vinext-image-url:${source.slice(0, -"?vinext-image-url".length)}`;
          }
          if (source.endsWith("?vinext-meta")) {
            return `\0vinext-image-meta:${source.slice(0, -"?vinext-meta".length)}`;
          }
          return null;
        },
      },

      load: {
        // A hook without a filter runs in JS for every module load of the build.
        filter: { id: /^\0vinext-image-(?:url|meta):/ },
        async handler(id) {
          if (id.startsWith("\0vinext-image-url:")) {
            const imagePath = id.replace("\0vinext-image-url:", "");
            this.addWatchFile(imagePath);
            return staticImageUrlModule(imagePath, this.environment.config.command);
          }
          if (!id.startsWith("\0vinext-image-meta:")) return null;
          const imagePath = id.replace("\0vinext-image-meta:", "");
          this.addWatchFile(imagePath);
          const isDev = this.environment.config.command === "serve";

          // Read from cache first
          const cache = imageImportDimCache;
          let meta = cache.get(imagePath);
          if (!meta) {
            // Like Next.js' next-image-loader: the dimensions, and a blur
            // placeholder for still JPEG, PNG, WebP and AVIF images.
            let buffer: Buffer | undefined;
            let dims = { width: 0, height: 0 };
            try {
              const { imageSize } = await import("image-size");
              buffer = fs.readFileSync(imagePath);
              const result = imageSize(buffer);
              dims = { width: result.width ?? 0, height: result.height ?? 0 };
            } catch {
              buffer = undefined;
            }
            let blur: StaticImageBlur = { blurWidth: 0, blurHeight: 0 };
            if (buffer) {
              let extension = path.extname(imagePath).slice(1).toLowerCase();
              if (extension === "jpg") extension = "jpeg";
              try {
                blur = await getStaticImageBlur(buffer, extension, dims, {
                  isDev,
                  root: root ?? process.cwd(),
                });
              } catch (error) {
                console.warn(
                  `[vinext] Failed to make the blur placeholder of ${imagePath}:`,
                  error,
                );
              }
            }
            meta = { ...dims, ...blur };
            if (buffer) cache.set(imagePath, meta);
          }

          if (isDev && meta.blurWidth > 0) {
            // As in `next dev`, the dev server makes the placeholder on request.
            return [
              `import url from ${JSON.stringify(imagePath + "?vinext-image-url")};`,
              `const meta = ${JSON.stringify(meta)};`,
              `meta.blurDataURL = ${JSON.stringify(`${nextConfig.basePath}/_next/image?`)} + ` +
                `new URLSearchParams({ url, w: String(meta.blurWidth), q: "${BLUR_QUALITY}" });`,
              "export default meta;",
            ].join("\n");
          }
          return `export default ${JSON.stringify(meta)};`;
        },
      },

      transform: {
        // Hook filter: Rolldown evaluates these on the Rust side, skipping
        // the JS handler entirely for files that don't match.
        filter: {
          // An Edge route's own module copy carries vinext's runtime qualifier
          // (cloudflare/vinext#2935) and rewrites its image imports too.
          id: {
            include: APP_ROUTE_SCRIPT_MODULE_ID_RE,
            exclude: [/node_modules/, VIRTUAL_MODULE_ID_RE],
          },
          code: new RegExp(`import\\s+\\w+\\s+from\\s+['"][^'"]+\\.(${IMAGE_EXTS})['"]`),
        },
        async handler(code, id) {
          // The `code` filter above (a regex) only decides whether to invoke
          // this handler; it can fire on text inside comments, strings, or
          // template literals. Scanning must therefore use the parser so we only
          // rewrite real `import X from '...'` declarations, not text that
          // merely looks like one. Regex-based scanning generated phantom
          // variables for commented-out imports, crashing SSR with
          // `__vinext_img_url_X is not defined`.

          // This plugin uses `enforce: "pre"`, so the handler runs on RAW
          // source — before the JSX/TS transform. Parsing it as plain
          // JavaScript would fail on JSX or TS type annotations, which
          // would silently skip image transforms for every `.tsx`/`.jsx`/typed
          // `.ts` file. (The adjacent `use-cache` plugin avoids this by running
          // after the JSX transform; we can't, since the import must be
          // rewritten before Vite resolves the asset.)
          //
          // Pick the parser language by extension. `.tsx`/`.jsx`/`.js`/`.mjs`
          // can contain JSX, so parse those as `tsx`. Plain `.ts` files must be
          // parsed as `ts`: the `tsx` grammar treats `<T>` as the start of a JSX
          // element, so legitimate TS-only syntax such as angle-bracket casts
          // (`<Foo>bar`) and non-comma generic arrows (`<T>(x) => x`) would fail
          // to parse, silently leaving image imports in those files
          // untransformed.
          const canonicalId = withoutAppRouteRuntime(id);
          const sourcePath = canonicalId.split("?", 1)[0];
          const lang = sourcePath.endsWith(".ts") ? "ts" : "tsx";
          const record = parseModuleRecord(code, lang);
          // Unparseable input (e.g. unsupported syntax) — leave untouched.
          if (!record) return null;

          const s = new MagicString(code);
          let hasChanges = false;
          const imageImports = new Set<string>();

          for (const importNode of record.staticImports) {
            const importPath = importNode.moduleRequest.value;
            if (!IMAGE_EXT_RE.test(importPath)) continue;

            // Only handle a single default import (`import X from '...'`),
            // matching the original behavior. Skip named/namespace imports and
            // side-effect-only imports (`import '...'`).
            if (importNode.entries.length !== 1) continue;
            const [entry] = importNode.entries;
            if (entry.importName.kind !== "Default") continue;
            const varName = entry.localName.value;

            // Resolve the absolute path of the image. Normalize separators
            // since the path is embedded in the ESM module specifier below,
            // which should use forward slashes. fs accepts them on Windows,
            // so existsSync still works.
            const dir = path.dirname(sourcePath);
            const resolvedImage = importPath.startsWith(".")
              ? path.resolve(dir, importPath)
              : (await this.resolve(importPath, canonicalId, { skipSelf: true }))?.id;
            if (!resolvedImage) continue;
            const absImagePath = toSlash(resolvedImage.split("?", 1)[0]);

            if (!fs.existsSync(absImagePath)) continue;
            // A loader rule (or a `turbopack.rules` module type) produces this
            // module instead: Turbopack matches its loader rules before its
            // static image rules.
            if (webpackLoadersPlugin.api.ruleApplies(this.environment, absImagePath, id)) continue;
            imageImports.add(absImagePath);

            // Replace the single import with two:
            // 1. URL module. In dev it delegates to Vite's asset server; in a
            //    production build it returns a stable Next-shaped URL and the
            //    client build writes the registered source under static/media.
            // 2. Meta import (we provide { width, height } and the blur placeholder)
            // Combined into a StaticImageData object.
            //
            // The binding is `var`, not `const`: the `import X` it replaces is a
            // module-scoped binding initialized before module-body execution, so
            // references to `X` that run before this textual position (a hoisted
            // function called above the import, or circular-import re-entry) work.
            // A block-scoped `const` would put `X` in a temporal dead zone until
            // this line, turning those references into a runtime
            // `Cannot access 'X' before initialization`. `var` hoists like the
            // import, so it never throws (it reads `undefined` before this line).
            const urlVar = `__vinext_img_url_${varName}`;
            const metaVar = `__vinext_img_meta_${varName}`;
            const replacement =
              `import ${urlVar} from ${JSON.stringify(absImagePath + "?vinext-image-url")};\n` +
              `import ${metaVar} from ${JSON.stringify(absImagePath + "?vinext-meta")};\n` +
              `var ${varName} = { src: ${urlVar}, height: ${metaVar}.height, width: ${metaVar}.width, ` +
              `blurDataURL: ${metaVar}.blurDataURL, blurWidth: ${metaVar}.blurWidth, blurHeight: ${metaVar}.blurHeight };`;

            s.overwrite(importNode.start, importNode.end, replacement);
            hasChanges = true;
          }

          if (!hasChanges) {
            staticImageImportsByModule.delete(id);
            return null;
          }
          staticImageImportsByModule.set(id, imageImports);

          return {
            code: s.toString(),
            map: s.generateMap({ hires: "boundary" }),
          };
        },
      },

      writeBundle: {
        sequential: true,
        order: "post",
        handler(outputOptions) {
          if (this.environment?.name !== "client") return;
          const clientOutDir = outputOptions.dir
            ? path.resolve(root, outputOptions.dir)
            : path.resolve(root, options.clientOutDir ?? path.join(buildOutDir, "client"));
          const assetsDir = resolveAssetsDir(nextConfig.assetPrefix);
          const activeImagePaths = new Set(
            Array.from(staticImageImportsByModule.values()).flatMap((imports) => [...imports]),
          );
          const nextWrittenFiles = new Set<string>();
          for (const imagePath of activeImagePaths) {
            if (!fs.existsSync(imagePath)) continue;
            const asset = staticImageAssets.get(imagePath) ?? createStaticImageAsset(imagePath);
            const outputPath = path.join(clientOutDir, assetsDir, asset.fileName);
            fs.mkdirSync(path.dirname(outputPath), { recursive: true });
            fs.writeFileSync(outputPath, asset.source);
            nextWrittenFiles.add(outputPath);
          }
          for (const outputPath of writtenStaticImageFiles) {
            if (!nextWrittenFiles.has(outputPath)) fs.rmSync(outputPath, { force: true });
          }
          writtenStaticImageFiles.clear();
          for (const outputPath of nextWrittenFiles) writtenStaticImageFiles.add(outputPath);
        },
      },
    } as Plugin & { _dimCache: Map<string, StaticImageMeta> },
    // Font owner marks for route-scoped font styles — see src/plugins/fonts.ts.
    // Runs before the font plugins, which rewrite the next/font imports.
    createFontOwnerPlugin({
      shimsDir: _shimsDir,
      onOwner(key) {
        fontOwnerKeys.add(key);
      },
    }),
    // The Pages Router's per-page font owners — see src/plugins/font-owner-manifest.ts
    createPagesFontOwnerManifestPlugin({
      canonicalizeModuleId: canonicalize,
      async getRoutes() {
        if (!hasPagesDir) return { appFile: null, pages: [] };
        const pages = await pagesRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher);
        return {
          appFile: findRouteFileWithExts(pagesDir, "_app", fileMatcher),
          pages: [
            ...pages.map((route) => ({ pattern: route.pattern, filePath: route.filePath })),
            // The error page renders as a page of its own, like Next.js' `/_error`
            // entry, with only `_app`'s fonts when the app has no custom one.
            {
              pattern: "/_error",
              filePath: findRouteFileWithExts(pagesDir, "_error", fileMatcher),
            },
          ],
        };
      },
      ownerKeys: fontOwnerKeys,
      outputRootExternals,
    }),
    // Google Fonts import rewrite + self-hosting — see src/plugins/fonts.ts
    createGoogleFontsPlugin(_fontGoogleShimPath, _shimsDir, fontCss),
    // Local font path resolution — see src/plugins/fonts.ts
    createLocalFontsPlugin(_shimsDir, fontCss),
    createFontCssPlugin(fontCss.store),
    // Barrel import optimization:
    // Rewrites `import { Slot } from "radix-ui"` → `import * as Slot from "@radix-ui/react-slot"`
    // for packages listed in optimizePackageImports or DEFAULT_OPTIMIZE_PACKAGES.
    // This prevents Vite from eagerly evaluating barrel re-exports that call
    // React.createContext() in RSC environments where createContext doesn't exist.
    createOptimizeImportsPlugin(() => nextConfig),
    // Dev-only: follow re-exports through side-effect-free modules in the RSC
    // environment so unused barrel leaves are not evaluated (Vite dev does not
    // tree-shake) — see src/plugins/dev-reexport-following.ts
    createDevReexportFollowingPlugin(),
    // next/dynamic preload metadata:
    // Mirrors Next.js's react-loadable transform by recording which resolved
    // module IDs belong to each dynamic() boundary. The runtime resolves those
    // IDs through Vite's build manifest so it can emit boundary-scoped preload
    // hints with the request CSP nonce.
    createDynamicPreloadMetadataPlugin(() => nextConfig?.turbopackTranspilePackages ?? []),
    // Fail the build on TypeScript in a dependency outside transpilePackages,
    // like next build — see src/plugins/foreign-typescript.ts
    createForeignTypeScriptPlugin({
      getTranspiledPackages: () => nextConfig?.turbopackTranspilePackages ?? [],
      // webpack's SWC loader also compiles optimizePackageImports packages,
      // Next's defaults included.
      getOptimizedPackages: () => getOptimizedPackageNames(nextConfig?.optimizePackageImports),
      getServerExternalPackages: () => resolvedServerExternalPackages,
      getTurbopackRuleGlobs: () => nextConfig?.turbopackRuleGlobs ?? [],
      hasCustomWebpackConfig: () => nextConfig?.customWebpackConfig ?? false,
    }),
    importMetaUrlCapability.vitePlugin,
    createExtensionlessDynamicImportPlugin(),
    // Expand Webpack's build-time `require.context(...)` into a static module
    // map backed by `import.meta.glob` — see src/plugins/require-context.ts
    createRequireContextPlugin(),
    // Inline binary assets fetched via `fetch(new URL("./asset", import.meta.url))` —
    // see src/plugins/og-assets.ts
    createOgInlineFetchAssetsPlugin(),
    // Dedupe/copy @vercel/og binary WASM assets in the RSC output — see src/plugins/og-assets.ts
    createOgAssetsPlugin(),
    // Register server-side `new URL("./asset", import.meta.url)` files so `fetch()`
    // can load them on Node and Workers — see src/plugins/server-url-assets.ts
    // (cloudflare/vinext#1824). Runs after the `pre` OG inliner, which keeps
    // inlining the exact `fetch(...).then((r) => r.arrayBuffer())` /
    // `readFileSync(...)` shapes.
    createServerUrlAssetsPlugin({
      isAppRouterOnly: () => hasAppDir && !hasPagesDir,
      async getRscManager(config) {
        const rscPluginModule = await rscPluginModulePromise;
        return rscPluginModule?.getPluginApi(config)?.manager;
      },
    }),
    // Collect SSR/RSC bundle externals and write dist/server/vinext-externals.json.
    // Used by emitStandaloneOutput to determine which packages to copy into
    // standalone/node_modules/ — uses the bundler's own import graph instead of
    // fragile regex scanning of emitted files.
    createServerExternalsManifestPlugin(),
    // Server externals reached only through `require()`, `createRequire` or
    // `require.resolve()` in bundled code, which Nitro can't see, get a
    // trace-only `require()` so Nitro copies them (#3950).
    createNitroRequiredExternalsPlugin({
      // Nitro's own condition for tracing externals instead of bundling them,
      // read in `applyToEnvironment`, after every Nitro module's setup.
      isEnabled: () => !!nitroTraceOptions?.node && nitroTraceOptions.noExternals !== true,
      getTracedExternals: () =>
        nitroTracedExternals(resolvedServerExternalPackages, nitroTraceOptions),
      // vinext's server environment output, which `renderChunk` already marked.
      isNitroServiceOutput: (id) =>
        !!nitroBuildDir &&
        isPathInside(path.join(canonicalize(nitroBuildDir), "vite/services"), canonicalize(id)),
    }),
    // Static `require("x")` calls through `createRequire(import.meta.url)`
    // resolve and bundle like any require, as webpack's Node parser does, so
    // the transitive-externals rule below applies to them too. Only builds
    // that run on Node: workerd bundles everything and has no such require.
    createCreateRequireCallsPlugin({
      getRoot: () => root,
      isNodeServerEnvironment: (environment) =>
        (environment.name === "rsc" || environment.name === "ssr") &&
        !hasCloudflarePlugin &&
        !(hasNitroPlugin && nitroHostRuntime === "worker"),
    }),
    // Preserve importer-relative package identity for nested copies of
    // serverExternalPackages. Next.js refuses to externalize these requests
    // when their importer and project-root resolutions differ.
    createTransitiveExternalsPlugin({
      getRoot: () => root,
      getExternalPackages: () => resolvedServerExternalPackages,
    }),
    // A server external's `next/*` imports reach vinext's shims, not the
    // `next` package: Node's resolution hooks, registered by each Node server
    // entry and by the prod server. Workers have no native externals.
    createExternalNextShimsPlugin({
      getRoot: () => root,
      getExternalPackages: () => nextConfig?.serverExternalPackages ?? [],
      getShimSpecifiers: () => [...Object.keys(nextShimMap), ..._reactServerShims.keys()],
      isWorkerRuntime: () =>
        hasCloudflarePlugin || (hasNitroPlugin && nitroHostRuntime === "worker"),
      entryIds: [RESOLVED_SERVER_ENTRY, RESOLVED_RSC_ENTRY, RESOLVED_APP_SSR_ENTRY],
      getPagesDir: () => (hasPagesDir ? pagesDir : null),
      runtimeModule: resolveRuntimeEntryModule("external-next-shims"),
      // Pages Router dependencies loaded from node_modules render in the SSR
      // environment; with React bundled there they get the bundle's copy.
      // Their styled-jsx is always the bundle's, whose registry the Pages
      // render collects. Only a build loads them from node_modules.
      getEnvironmentSpecifiers: (environmentName, mode) =>
        environmentName === "ssr" &&
        hasPagesDir &&
        !hasCloudflarePlugin &&
        nextConfig?.bundlePagesRouterDependencies !== true
          ? [
              ...bundledReactSpecifiers(nextConfig?.transpilePackages ?? []),
              ...(mode === "build" ? styledJsxExternalSpecifiers(nextSwcLoader) : []),
            ]
          : [],
      // Their `next/*` imports reach the shims too. The registry is linked
      // before the build finds which of them stay external, so every declared
      // dependency that may is scanned (the list Nitro traces).
      getEnvironmentExternalPackages: (environmentName) =>
        environmentName === "ssr" &&
        hasPagesDir &&
        !hasCloudflarePlugin &&
        nextConfig?.bundlePagesRouterDependencies !== true
          ? pagesExternalCandidates(root, pagesBundledPackages)
          : [],
    }),
    // Write image config JSON for the App Router production server.
    // The App Router RSC entry doesn't export vinextConfig (that's a Pages
    // Router pattern), so we write a separate JSON file at build time that
    // prod-server.ts reads at startup for SVG/security header config.
    // Write BUILD_ID to dist/server/ so post-build tools such as seed-cache can
    // read the build identifier without depending on the prerender manifest.
    // Uses writeBundle (not closeBundle) with a one-time write guard so the file
    // is written exactly once per build regardless of how many environments are
    // active (App Router RSC+SSR+client, Pages Router SSR+client, etc.).
    //
    // closeBundle does not fire reliably during the multi-environment
    // createBuilder().buildApp() pipeline used for App Router production builds,
    // so the file was silently never written for pure App Router apps. writeBundle
    // fires for every emitted bundle, so the guard captures the first one. The path is always
    // <build.outDir>/server/BUILD_ID (dist/server/BUILD_ID by default) —
    // derived from the build output root, not from the per-environment
    // options.dir — so it works for all router types.
    (() => {
      let buildIdWritten = false;
      return {
        name: "vinext:build-id",
        apply: "build" as const,
        enforce: "post" as const,
        writeBundle: {
          sequential: true,
          order: "post" as const,
          handler() {
            if (buildIdWritten || !isServerEnvironment(this.environment)) return;
            buildIdWritten = true;
            const outDir = path.resolve(root, buildOutDir, "server");
            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(path.join(outDir, "BUILD_ID"), nextConfig!.buildId);
            if (rscBuildIdentity) {
              fs.writeFileSync(path.join(outDir, "RSC_BUILD_ID"), rscBuildIdentity);
            }
          },
        },
      };
    })(),
    // Mix experimental.outputHashSalt / NEXT_HASH_SALT into chunk content hashes.
    // This changes output filenames (e.g., index-[hash].js) without modifying source.
    // Uses augmentChunkHash (supported by Rolldown) instead of the unsupported output.hashSalt.
    {
      name: "vinext:hash-salt",
      apply: "build",
      augmentChunkHash() {
        // Only apply to client environment; SSR/RSC don't use content hashing
        if (this.environment?.name !== "client") return;
        const salt = nextConfig?.hashSalt;
        if (salt) {
          return salt;
        }
      },
    },
    // Note: augmentChunkHash only affects JS chunk hashes. CSS and static asset
    // hashes are not salted, which is a known gap vs Next.js behavior.
    // Write vinext-server.json to dist/server/ with a per-build prerender secret.
    // The prerender secret is used by prod-server.ts and the Worker entries to
    // authenticate requests to the internal /__vinext/prerender/* endpoints.
    // A new secret is generated on every build so it rotates with every deployment.
    //
    // The secret is generated once at plugin creation time so that both the rsc
    // and ssr environments write the exact same value (they share the same
    // closure). Without this, each env would call randomBytes() independently
    // and the second write would silently overwrite the first with a different
    // secret, causing prerender auth to fail for whichever env's server reads
    // the file last.
    {
      name: "vinext:server-manifest",
      apply: "build" as const,
      enforce: "post" as const,
      writeBundle: {
        sequential: true,
        order: "post" as const,
        handler(options: { dir?: string }) {
          const environment = this.environment;
          // App Router metadata belongs to its RSC build. Pages Router may use
          // Vite's `ssr` environment or a platform-owned server environment
          // such as the one created by the Cloudflare Vite plugin.
          if (
            !environment ||
            (hasAppDir ? environment.name !== "rsc" : !isServerEnvironment(environment))
          ) {
            return;
          }

          const outDir = options.dir;
          if (!outDir) return;

          // Post-build discovery deliberately reads metadata from the
          // platform-independent server directory. An adapter may emit either
          // router's executable graph elsewhere, so retain an adjacent copy
          // and also publish the canonical copy.
          const canonicalServerDir = path.resolve(root, buildOutDir, "server");
          if (selectedMultiStageOutput) {
            if (readPrerenderSecret(canonicalServerDir) === prerenderSecret) {
              for (const runtimeOutputDir of readServerRuntimeOutputDirs(
                canonicalServerDir,
                root,
              )) {
                serverRuntimeOutputDirs.add(runtimeOutputDir);
              }
            }
            serverRuntimeOutputDirs.add(path.resolve(outDir));
          }
          const manifest = {
            prerenderSecret,
            // next.config `compress`, read by the Node production server for
            // every entry shape (including Worker-style facades).
            compress: nextConfig?.compress !== false,
            // next.config `generateEtags`, read by the Node production server
            // for static files.
            generateEtags: nextConfig?.generateEtags !== false,
            ...(serverRuntimeOutputDirs.size === 0
              ? {}
              : {
                  runtimeOutputDirs: [...serverRuntimeOutputDirs]
                    .map((runtimeOutputDir) => path.relative(root, runtimeOutputDir) || ".")
                    .sort(),
                }),
          };
          const source = JSON.stringify(manifest);
          fs.writeFileSync(path.join(outDir, "vinext-server.json"), source);

          if (path.resolve(outDir) !== canonicalServerDir) {
            fs.mkdirSync(canonicalServerDir, { recursive: true });
            fs.writeFileSync(path.join(canonicalServerDir, "vinext-server.json"), source);
          }
        },
      },
    },
    // No Nitro `swr`/`cache` routeRules are generated for `revalidate` routes.
    // vinext's own ISR cache already serves them, and only it can see
    // request-time dynamic usage (cookies(), headers(), draft mode) and
    // on-demand revalidation. A Nitro response cache keyed by path would
    // replay per-user responses to other users.
    {
      name: "vinext:nitro-setup",
      configResolved(config) {
        nitroPublicDir = config.publicDir;
        // Nitro publishes Vite's `build.outDir` as static files, and vinext
        // keeps its server metadata (the prerender secret in
        // vinext-server.json) and the hybrid Pages server bundle in
        // <outDir>/server. Nitro's ignore patterns also apply to its public
        // assets.
        if (nitroOptions && !nitroOptions.dev) {
          nitroOptions.ignore ??= [];
          nitroOptions.ignore.push(`${path.resolve(root, buildOutDir, "server")}/**`);
        }
      },
      // Nitro points the client build at its static output, so Vite's build
      // metadata (`.vite/`) lands there, and vinext reads it during the build.
      // Remove it before Nitro bundles its server, which lists every file in
      // that directory as a static asset, so the source-file → chunk mapping
      // and unlinked route paths aren't served. The Node server and
      // `.assetsignore` on Cloudflare keep it private the same way.
      buildStart() {
        if (this.environment?.name !== "nitro" || this.environment.mode !== "build") return;
        const config = this.environment.getTopLevelConfig();
        const clientOutDir = config.environments.client?.build.outDir;
        if (!clientOutDir) return;
        fs.rmSync(path.resolve(config.root, clientOutDir, ".vite"), {
          recursive: true,
          force: true,
        });
      },
      // Build the RSC and SSR services as one chunk each under Nitro (#3478).
      // Split, a service's lazy chunks import the code they share with its
      // entry back from the entry chunk (`import { … } from "../../index.js"`),
      // so the entry module is both the target of Nitro's `import()` of the
      // service and a static dependency of the service's own dynamic chunks.
      // When Nitro bundles that graph again and splits it, rolldown moves the
      // entry module into a second shared chunk (`_ssr/rsc2.mjs`) and exports
      // the entry's namespace object (`rsc_exports`) from it without declaring
      // it, so every route answered 500. Unsplit, nothing imports the entry
      // statically and Nitro still loads each service lazily. Rolldown keeps
      // the inlined dynamic imports lazy (each module runs on its first
      // `import()`), as the split chunks did. An app that chose its own server
      // chunking in its config keeps it. Chunking another plugin set does not
      // count: whatever it is, it splits the service again.
      outputOptions(output) {
        const environment = this.environment;
        if (!hasNitroPlugin || environment?.mode !== "build") return;
        if (environment.name !== "rsc" && environment.name !== "ssr") return;
        if (appChosenServerChunking.has(environment.name)) return;
        const singleChunk = { ...output, codeSplitting: false };
        for (const option of ["advancedChunks", "inlineDynamicImports", "manualChunks"]) {
          Reflect.deleteProperty(singleChunk, option);
        }
        return singleChunk;
      },
      // Ship the routes the prerender phase rendered before this bundle was
      // built (vinext:build-lifecycle-host-prerender) inside Nitro's server
      // output, where the service entries seed them from (#3431). Presets
      // without a filesystem (`node: false`, Workers) can't read them; their
      // Nitro plugin carries the output inline instead
      // (registerNitroPrerenderAssetsPlugin).
      generateBundle(_options, bundle) {
        if (this.environment?.name !== "nitro" || !nitroPrerenderManifestDir) return;
        if (!nitroOptions || nitroOptions.dev || nitroOptions.node === false) return;
        emitNitroPrerenderOutput({
          manifestDir: nitroPrerenderManifestDir,
          bundle,
          emitAsset: (fileName, source) => {
            this.emitFile({ type: "asset", fileName, source });
          },
        });
      },
      // Runs after Nitro's dependency trace (its externals plugin's `buildEnd`)
      // and before Nitro's `compiled` hook, where presets package serverDir.
      writeBundle() {
        if (this.environment?.name === "nitro") writeNitroTraceIncludes?.();
      },
      nitro: {
        setup: async (nitro: NitroSetupContext) => {
          nitroOptions = nitro.options;
          // Nitro's prerenderer re-runs module setup with a Node preset, between
          // the server environment builds and the main Nitro build, so the
          // `require()` marking reads the main build's options.
          if (nitro.options.preset !== "nitro-prerender") nitroTraceOptions = nitro.options;
          // Nitro publishes Vite's build.outDir as static files, and its dev
          // server serves them without its ignore patterns, so it would serve
          // the last production build's <build.outDir>/server, including the
          // prerender secret in vinext-server.json. Vite serves the client in
          // dev, so drop that entry before Nitro creates its dev server. A
          // build ignores its <dir>/server, which is the build.outDir Nitro
          // saw and may differ from the final one. Nitro adds the entry as the
          // last public asset and then calls build:before, so take it as that
          // call starts, before any other module's hooks (including
          // beforeEach callbacks) can add assets.
          const callHook = nitro.hooks.callHook.bind(nitro.hooks);
          nitro.hooks.callHook = (name, ...args) => {
            if (name === "build:before") {
              nitro.hooks.callHook = callHook;
              const viteOutput = nitro.options.publicAssets?.at(-1);
              if (
                viteOutput?.baseURL === "/" &&
                viteOutput.fallthrough === true &&
                viteOutput.maxAge === 0
              ) {
                if (nitro.options.dev) {
                  nitro.options.publicAssets!.pop();
                } else {
                  // Nitro reads a relative dir from the working directory.
                  nitro.options.ignore ??= [];
                  nitro.options.ignore.push(`${path.resolve(viteOutput.dir, "server")}/**`);
                }
              }
            }
            return callHook(name, ...args);
          };
          nitroBuildDir = nitro.options.buildDir
            ? path.resolve(root, nitro.options.buildDir)
            : undefined;
          nitroHostRuntime = nitro.options.exportConditions?.includes("workerd")
            ? "worker"
            : "node";
          if (!nextConfig) return;
          if (!hasAppDir && !hasPagesDir) return;

          // Nitro's static handler serves compiled service workers in a build.
          // Give them Next.js's headers through a route rule (as Nitro does for
          // its own public asset cache headers): revalidated on every use, and
          // allowed to register at `basePath`, above their own directory. In
          // dev, vinext's middleware serves them with these headers itself.
          if (!nitro.options.dev) {
            const serviceWorkerRoute = `/${serviceWorkerOutputDir(nextConfig.basePath)}**`;
            const routeRules = (nitro.options.routeRules ??= {});
            routeRules[serviceWorkerRoute] = {
              ...routeRules[serviceWorkerRoute],
              headers: {
                ...routeRules[serviceWorkerRoute]?.headers,
                "cache-control": SERVICE_WORKER_CACHE_CONTROL,
                "service-worker-allowed": serviceWorkerAllowedHeader(nextConfig.basePath),
              },
            };
          }

          // Saves each request's raw target before h3 can rewrite req.url. The
          // dev server checks the raw target itself.
          if (!nitro.options.dev) {
            const requestTargetPlugin = resolveRuntimeEntryModule("nitro-request-target-plugin");
            nitro.options.plugins ??= [];
            if (!nitro.options.plugins.includes(requestTargetPlugin)) {
              nitro.options.plugins.push(requestTargetPlugin);
            }
          }

          // A server external's `next/*` resolves to vinext's shims once the
          // hooks are installed; a runtime plugin installs them before Nitro
          // links the service that imports the external. Workers have no
          // native externals.
          if (nitroHostRuntime === "node" && (nextConfig.serverExternalPackages?.length ?? 0) > 0) {
            registerNitroExternalNextShims(
              nitro.options,
              resolveRuntimeEntryModule("external-next-shims"),
              nitroBuildDir,
            );
          }

          // Seeds the prerendered routes on a preset without a filesystem,
          // which gets the prerender phase's output inlined (#3431).
          registerNitroPrerenderAssetsPlugin(nitro.options, () => nitroPrerenderManifestDir);

          nitroPublicFiles = registerNitroPublicFiles(
            nitro.options,
            NITRO_PUBLIC_FILES_PLUGIN,
            () => scanPublicFiles(root, nitroPublicDir),
          );

          nitro.options.traceDeps = nitroNamedTraceDeps(
            nitro.options.traceDeps ?? [],
            nextConfig.transpilePackages ?? [],
          );
          if (
            resolvedServerExternalPackages.length > 0 ||
            pagesNitroExternalCandidates.length > 0
          ) {
            // Nitro reads `traceDeps` right after `build:before`. Merging once
            // every handler of that hook has run (hookable's `afterEach`) sees
            // an `!name` opt-out from any Nitro module, whatever its order.
            // That happens before any environment is built, so the Pages
            // Router's dependencies are named up front: as patterns, only the
            // ones the server output leaves external are copied.
            nitro.hooks.afterEach((event) => {
              if (event.name !== "build:before") return;
              nitro.options.traceDeps = mergeNitroTraceDeps(nitro.options.traceDeps, [
                ...resolvedServerExternalPackages,
                ...pagesNitroExternalCandidates,
              ]);
            });
          }

          if (nitro.options.dev) return;

          // An absolute-URL `assetPrefix` with a path component
          // (`https://cdn.example.com/sub`) emits `/sub/_next/static/...` URLs
          // but writes the files to `_next/static/...` (see resolveAssetsDir).
          // Next.js serves them from the deployment origin under the prefix's
          // path too, through a built-in `<prefix>/_next/:path+` rewrite
          // (packages/next/src/lib/load-custom-routes.ts, loadRewrites), and
          // `vinext start` strips the prefix (resolveAppRouterAssetPath).
          // Nitro's static handler only knows the on-disk layout, so the
          // prefixed URL reached vinext and got its static 404 (#3765).
          // Publish the same files under the prefixed path as well: Nitro
          // serves them, or its CDN does on presets whose server doesn't
          // serve static files. Misses still fall through to vinext, which
          // runs middleware before its plain-text static 404.
          const nitroAssetPathPrefix = assetPrefixPathname(nextConfig.assetPrefix);
          if (
            isAbsoluteAssetPrefix(nextConfig.assetPrefix) &&
            nitroAssetPathPrefix &&
            nitro.options.output?.publicDir
          ) {
            const baseURL = `${nitroAssetPathPrefix}/${ASSET_PREFIX_URL_DIR}`;
            nitro.options.publicAssets ??= [];
            nitro.options.publicAssets.push({
              dir: path.join(nitro.options.output.publicDir, ASSET_PREFIX_URL_DIR),
              baseURL,
              fallthrough: true,
              maxAge: 0,
            });
            // Nitro gives the client `assetsDir` an immutable cache rule
            // (buildEnvironments in nitro/dist/vite.mjs). Give the prefixed
            // copy the same one.
            nitro.options.routeRules ??= {};
            const rule = (nitro.options.routeRules[`${baseURL}/**`] ??= {});
            const headers = rule.headers ?? {};
            if (!headers["cache-control"]) {
              rule.headers = { ...headers, "cache-control": "public, max-age=31536000, immutable" };
            }
          }

          // outputFileTracingIncludes / outputFileTracingExcludes (#5131).
          // Nitro traces externals file by file, so files a package only reads
          // at runtime (TypeScript's lib.*.d.ts for twoslash) were left out of
          // .output/server/node_modules. Next.js adds and removes them per
          // route in packages/next/src/build/collect-build-traces.ts.
          const { outputFileTracingIncludes, outputFileTracingExcludes } = nextConfig;
          if (
            Object.keys(outputFileTracingIncludes).length === 0 &&
            Object.keys(outputFileTracingExcludes).length === 0
          ) {
            return;
          }
          const { collectTraceRouteNames, createNitroTraceIncludes } =
            await import("./build/nitro-trace-includes.js");
          const traceIncludes = createNitroTraceIncludes({
            root,
            routes: await collectTraceRouteNames({
              appDir: hasAppDir ? appDir : null,
              pagesDir: hasPagesDir ? pagesDir : null,
              pageExtensions: nextConfig.pageExtensions,
              // Next.js names root server entries after their file.
              rootEntries: [
                ...(instrumentationPath ? ["instrumentation"] : []),
                ...(middlewarePath ? [isProxyFile(middlewarePath) ? "proxy" : "middleware"] : []),
              ],
            }),
            includes: outputFileTracingIncludes,
            excludes: outputFileTracingExcludes,
            warn: nitro.logger?.warn ?? console.warn,
          });
          if (!traceIncludes) return;
          const traceOpts = (nitro.options.traceOpts ??= {});
          const traceHooks = (traceOpts.hooks ??= {});
          const userTracedFiles = traceHooks.tracedFiles;
          traceHooks.tracedFiles = async (tracedFiles) => {
            traceIncludes.tracedFiles(tracedFiles);
            await userTracedFiles?.(tracedFiles);
          };
          const userTracedPackages = traceHooks.tracedPackages;
          traceHooks.tracedPackages = async (tracedPackages) => {
            traceIncludes.tracedPackages(tracedPackages);
            await userTracedPackages?.(tracedPackages);
          };
          // Nitro skips the dependency trace, and so the hooks above, when the
          // server bundle has no traced externals; writeBundle copies the
          // included files then, and the files of nested packages the hook
          // could not hand to Nitro. Worker presets have no node_modules
          // output at all.
          const serverDir = nitro.options.output?.serverDir;
          if (
            serverDir &&
            nitro.options.node !== false &&
            nitro.options.preset !== "nitro-prerender"
          ) {
            writeNitroTraceIncludes = () => traceIncludes.write(serverDir);
          }
        },
      },
    } as Plugin & {
      nitro: { setup: (nitro: NitroSetupContext) => Promise<void> };
    }, // Nitro plugin extension convention: https://nitro.build/guide/plugins
    // Nitro builds bundle the RSC environment's dependencies (noExternal, so
    // the react-server condition applies, #3219) and then bundle the service
    // output again. A bare import inside a dependency that resolves nowhere,
    // such as the guarded `if (Math.random() < 0) import("fail")` of Next's
    // esm-externals fixture, then failed the build (#3439). Next.js leaves
    // such packages external on the server (esmExternals,
    // packages/next/src/build/handle-externals.ts), so the import only fails
    // if it runs. Keep it external the same way. Running after Vite's
    // resolver, this sees only imports nothing resolved, and only from
    // node_modules or the service output Nitro re-bundles; app code still
    // fails the build on an unresolvable import.
    {
      name: "vinext:nitro-unresolved-dependency-imports",
      apply: "build",
      enforce: "post",
      resolveId: {
        filter: { id: /^(?:@[^/\s:]+\/)?[^./\0#@\s:][^:\0]*$/ },
        async handler(source, importer, resolveOptions) {
          if (!hasNitroPlugin || !importer) return null;
          const environmentName = this.environment?.name;
          if (
            environmentName !== "rsc" &&
            environmentName !== "ssr" &&
            environmentName !== "nitro"
          ) {
            return null;
          }
          const importerPath = toSlash(importer);
          const isDependencyImporter =
            importerPath.includes("/node_modules/") ||
            (nitroBuildDir !== undefined &&
              isPathInsideOrEqual(toSlash(nitroBuildDir), importerPath));
          if (!isDependencyImporter) return null;
          const resolved = await this.resolve(source, importer, {
            ...resolveOptions,
            skipSelf: true,
          });
          return resolved ?? { id: source, external: true };
        },
      },
    } satisfies Plugin,
    // Vite can emit empty SSR manifest entries for modules that Rollup inlines
    // into another chunk. Pages Router looks up assets by page module path at
    // runtime, so rebuild those mappings from the emitted client bundle.
    {
      name: "vinext:ssr-manifest-backfill",
      apply: "build",
      enforce: "post",
      writeBundle: {
        sequential: true,
        order: "post",
        handler(options, bundle) {
          const outDir = options.dir;
          if (!outDir) return;

          const viteDir = path.join(outDir, ".vite");
          const ssrManifestPath = path.join(viteDir, "ssr-manifest.json");
          if (!fs.existsSync(ssrManifestPath)) return;

          try {
            const ssrManifest = JSON.parse(fs.readFileSync(ssrManifestPath, "utf-8")) as Record<
              string,
              string[]
            >;
            const buildRoot = this.environment?.config.root ?? process.cwd();
            const buildBase = this.environment?.config.base ?? "/";
            const augmentedManifest = augmentSsrManifestFromBundle(
              ssrManifest,
              bundle as Record<string, BundleBackfillChunk | { type: string }>,
              buildRoot,
              buildBase,
            );
            fs.writeFileSync(ssrManifestPath, JSON.stringify(augmentedManifest, null, 2));
          } catch (err) {
            // Leave Vite's manifest untouched if parsing fails.
            console.warn("[vinext] Failed to augment SSR manifest:", err);
          }
        },
      },
    },
    {
      name: "vinext:next-client-runtime-manifests",
      apply: "build",
      enforce: "post",
      writeBundle: {
        sequential: true,
        order: "post",
        async handler(outputOptions: { dir?: string }) {
          const clientDir = outputOptions.dir;
          if (!clientDir) return;

          const isClientBuild = this.environment?.name === "client";
          if (!isClientBuild) return;

          const pageRoutes = hasPagesDir
            ? (
                await Promise.all([
                  pagesRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher),
                  apiRouter(pagesDir, nextConfig?.pageExtensions, fileMatcher),
                ])
              ).flat()
            : [];

          emitNextClientRuntimeManifests({
            clientDir,
            assetsSubdir: resolveAssetsDir(nextConfig.assetPrefix),
            buildId: nextConfig.buildId,
            rewrites: nextConfig.rewrites,
            pages: pageRoutes.map((route) =>
              getPagesManifestPage(pagesDir, route.filePath, fileMatcher),
            ),
          });
        },
      },
    },
    // Build-time precompression: generate .br, .gz, .zst for hashed assets.
    // Runs after the client bundle is written so compressed variants are
    // available for the production server's static file cache.
    // Opt in via `precompress: true` or VINEXT_PRECOMPRESS=1.
    // Not useful for edge platforms (Cloudflare Workers, Nitro)
    // that handle compression at the CDN layer.
    (() => {
      let pendingPrecompress: Promise<void> | null = null;
      let pendingPrecompressError: unknown = null;

      return {
        name: "vinext:precompress",
        apply: "build" as const,
        enforce: "post" as const,
        writeBundle: {
          sequential: true,
          order: "post" as const,
          handler(outputOptions: { dir?: string }) {
            if (this.environment?.name !== "client") return;

            if (!options.precompress && process.env.VINEXT_PRECOMPRESS !== "1") return;

            const outDir = outputOptions.dir;
            if (!outDir) return;

            // Only precompress hashed assets — public directory files use
            // on-the-fly compression since they may change between deploys.
            // When `assetPrefix` is configured the assets live under a
            // different subdirectory (e.g. `cdn/_next/static/`); resolve from
            // the config so we walk the actual on-disk layout.
            const assetsSubdir = resolveAssetsDir(nextConfig.assetPrefix);
            const assetsDir = path.join(outDir, assetsSubdir);
            if (!fs.existsSync(assetsDir)) return;

            const isTTY = process.stderr.isTTY;
            let lastLineLen = 0;

            // Start precompression as soon as the client bundle is written, but
            // defer awaiting it until the SSR environment finishes. This overlaps
            // the extra asset work with the final build phase instead of putting
            // the full precompression cost on the critical path of step 4/5.
            pendingPrecompressError = null;
            pendingPrecompress = (async () => {
              const result = await precompressAssets(outDir, {
                assetsDir: assetsSubdir,
                onProgress: (completed, total, file) => {
                  if (!isTTY) return;
                  const pct = total > 0 ? Math.floor((completed / total) * 100) : 0;
                  const bar = `[${"█".repeat(Math.floor(pct / 5))}${" ".repeat(20 - Math.floor(pct / 5))}]`;
                  const maxFile = 30;
                  const fileLabel = file.length > maxFile ? "…" + file.slice(-(maxFile - 1)) : file;
                  const line = `Compressing assets... ${bar} ${String(completed).padStart(String(total).length)}/${total} ${fileLabel}`;
                  const padded = line.padEnd(lastLineLen);
                  lastLineLen = line.length;
                  process.stderr.write(`\r${padded}`);
                },
              });
              if (isTTY) {
                process.stderr.write(`\r${" ".repeat(lastLineLen)}\r`);
              }
              if (result.filesCompressed > 0) {
                const ratio = (
                  (1 - result.totalBrotliBytes / result.totalOriginalBytes) *
                  100
                ).toFixed(1);
                console.log(
                  `  Precompressed ${result.filesCompressed} assets (${ratio}% smaller with brotli)`,
                );
              }
            })().catch((error) => {
              pendingPrecompressError = error;
              // Log immediately so the error isn't invisible if closeBundle
              // never fires (e.g. a crash in a later SSR build plugin).
              console.error("[vinext] Precompression failed:", error);
            });
          },
        },
        closeBundle: {
          sequential: true,
          order: "post" as const,
          async handler() {
            if (this.environment?.name !== "ssr") return;
            if (!pendingPrecompress) return;

            const task = pendingPrecompress;
            pendingPrecompress = null;
            await task;
            if (pendingPrecompressError) {
              const error = pendingPrecompressError;
              pendingPrecompressError = null;
              throw error;
            }
          },
        },
      };
    })(),
    {
      name: "vinext:pages-client-assets",
      apply: "build",
      enforce: "post",
      // See vinext:pages-client-assets-resolver above.
      sharedDuringBuild: true,
      writeBundle(_options, bundle) {
        if (this.environment.name !== "client") return;
        clientBuildFiles = collectClientBuildFiles(Object.keys(bundle));
      },
      closeBundle: {
        sequential: true,
        order: "post",
        handler() {
          const envConfig = this.environment.config;
          if (this.environment.name === "client") {
            const buildRoot = envConfig.root ?? process.cwd();
            const clientDir = path.resolve(buildRoot, envConfig.build.outDir);
            const runtimeMetadata = computeClientRuntimeMetadata({
              clientDir,
              assetBase: envConfig.base ?? "/",
              assetPrefix: nextConfig.assetPrefix,
              includeClientEntry: !hasAppDir ? true : hasPagesDir ? "pages-client-entry" : false,
              sriAlgorithm: nextConfig.sriAlgorithm,
            });

            let ssrManifest: Record<string, string[]> | undefined;
            const ssrManifestPath = path.join(clientDir, ".vite", "ssr-manifest.json");
            if (fs.existsSync(ssrManifestPath)) {
              try {
                ssrManifest = JSON.parse(fs.readFileSync(ssrManifestPath, "utf-8"));
              } catch {
                // A malformed Vite manifest should not make the runtime descriptor invalid.
              }
            }

            pagesClientAssetsModule = buildPagesClientAssetsModule({
              clientEntry: runtimeMetadata.clientEntryFile ?? undefined,
              appBootstrapPreinitModules: runtimeMetadata.appBootstrapPreinitModules,
              appBootstrapPreloadModules: runtimeMetadata.appBootstrapPreloadModules,
              appRouteManifestModule: runtimeMetadata.appRouteManifestModule,
              integrity: runtimeMetadata.integrity,
              appClientReferenceChunks: runtimeMetadata.appClientReferenceChunks,
              ssrManifest,
              cssGraph: runtimeMetadata.cssGraph,
              sharedChunks: runtimeMetadata.sharedChunks,
              lazyChunks: runtimeMetadata.lazyChunks ?? undefined,
              dynamicPreloads: runtimeMetadata.dynamicPreloads ?? undefined,
              crossOrigin: nextConfig.crossOrigin ?? "",
              clientBuildFiles: clientBuildFiles.length > 0 ? clientBuildFiles : undefined,
            });
          }

          if (pagesClientAssetsModule === null && pagesClientAssetsOutputDirs.size === 0) return;
          if (pagesClientAssetsModule === null) {
            const emptyModule = buildPagesClientAssetsModule({});
            for (const outputDir of pagesClientAssetsOutputDirs) {
              writePagesClientAssetsModuleIfMissing(outputDir, emptyModule);
            }
            return;
          }
          for (const outputDir of pagesClientAssetsOutputDirs) {
            fs.mkdirSync(outputDir, { recursive: true });
            fs.writeFileSync(
              path.join(outputDir, PAGES_CLIENT_ASSETS_MODULE),
              pagesClientAssetsModule,
            );
          }
        },
      },
      buildApp() {
        if (pagesClientAssetsModule === null) return Promise.resolve();
        for (const outputDir of pagesClientAssetsOutputDirs) {
          fs.mkdirSync(outputDir, { recursive: true });
          fs.writeFileSync(
            path.join(outputDir, PAGES_CLIENT_ASSETS_MODULE),
            pagesClientAssetsModule,
          );
        }
        return Promise.resolve();
      },
    },
    {
      name: "vinext:inline-css-manifest",
      apply: "build",
      enforce: "post",
      closeBundle: {
        sequential: true,
        order: "post",
        handler() {
          if (this.environment?.name !== "client") return;
          if (!hasAppDir || nextConfig?.inlineCss !== true) return;

          const envConfig = this.environment?.config;
          if (!envConfig) return;

          const buildRoot = envConfig.root ?? process.cwd();
          const clientDir = path.resolve(buildRoot, envConfig.build.outDir);
          const manifest = collectInlineCssManifest(clientDir, nextConfig.assetPrefix);
          // Read the RSC environment's resolved outDir rather than the value
          // vinext configured: host plugins move it (Nitro writes the RSC
          // service to <buildDir>/vite/services/rsc and bundles it from
          // there), and a manifest injected into an unused dist/server entry
          // never reaches the server, so CSS would not be inlined.
          const rscOutDir = path.resolve(
            buildRoot,
            this.environment?.getTopLevelConfig().environments.rsc?.build.outDir ??
              options.rscOutDir ??
              path.join(buildOutDir, "server"),
          );
          for (const entryFile of ["index.js", "index.mjs"]) {
            if (injectInlineCssManifestGlobal(path.join(rscOutDir, entryFile), manifest)) break;
          }
        },
      },
    },
    // `vite preview` for plain Node Pages Router builds. App Router builds use
    // @vitejs/plugin-rsc's preview handler, and Cloudflare and Nitro builds
    // their own plugins. Like plugin-rsc's, this handler runs after Vite's
    // preview middleware (proxy, compression, `base`, static files), so it
    // only handles the requests Vite doesn't serve.
    {
      name: "vinext:preview-server",
      async configurePreviewServer(server) {
        if (hasAppDir || hasCloudflarePlugin || hasNitroPlugin) return;
        if (nextConfig?.output === "export") return;
        const { createPagesPreviewHandler } = await import("./server/prod-server.js");
        const { build, environments, preview, root } = server.config;
        const handler = await createPagesPreviewHandler({
          clientDir: path.resolve(
            root,
            environments.client?.build.outDir ?? path.join(build.outDir, "client"),
          ),
          serverDir: path.resolve(
            root,
            environments.ssr?.build.outDir ?? path.join(build.outDir, "server"),
          ),
          host: typeof preview.host === "string" ? preview.host : "localhost",
          port: preview.port ?? 4173,
        });
        if (!handler) return;
        return () => {
          server.middlewares.use((req, res) => {
            // Vite's `base` middleware strips `basePath` (vinext sets `base` to
            // it), and the Pages handler routes below it. `req.url` may also
            // carry a `preview.proxy` bypass rewrite.
            if (nextConfig?.basePath) req.url = nextConfig.basePath + (req.url ?? "/");
            handler(req, res);
          });
        };
      },
    },
    // Cloudflare Workers production build integration. Generate immutable
    // asset headers after the client environment builds.
    {
      name: "vinext:cloudflare-build",
      apply: "build",
      enforce: "post",
      closeBundle: {
        sequential: true,
        order: "post",
        async handler() {
          const envName = this.environment?.name;
          if (!envName || !hasCloudflarePlugin) return;
          if (envName !== "client") return;

          const envConfig = this.environment?.config;
          if (!envConfig) return;
          const buildRoot = envConfig.root ?? process.cwd();
          const clientDir = path.resolve(buildRoot, envConfig.build.outDir);

          // Generate _headers file for Cloudflare Workers static asset caching.
          // Vite outputs content-hashed files (JS, CSS, fonts) to the assetsDir
          // (defaults to `_next/static` — Next.js's canonical convention; see
          // resolveAssetsDir in utils/asset-prefix.ts). These are safe to
          // cache indefinitely since the hash changes on any content change.
          // Without this, Cloudflare serves them with max-age=0 which forces
          // unnecessary revalidation on every page load.
          const headersPath = path.join(clientDir, "_headers");
          // Service workers keep a stable URL across builds, so like Next.js
          // they are revalidated on every use instead of cached immutably, and
          // register at `basePath` (above their own directory), which needs
          // `Service-Worker-Allowed`. The rule follows every other one, so its
          // `!` detach drops a broader rule's Cache-Control. A user `_headers`
          // gets it appended, as registration fails without it.
          const serviceWorkerRule = fs.existsSync(
            path.join(clientDir, serviceWorkerOutputDir(nextConfig.basePath)),
          )
            ? serviceWorkerHeadersRule(nextConfig.basePath)
            : "";
          if (!fs.existsSync(headersPath)) {
            const assetsDir = envConfig.build?.assetsDir ?? ASSET_PREFIX_URL_DIR;
            const headersContent = [
              "# Cache content-hashed assets immutably (generated by vinext)",
              `/${assetsDir}/*`,
              "  Cache-Control: public, max-age=31536000, immutable",
              "",
            ].join("\n");
            fs.mkdirSync(clientDir, { recursive: true });
            fs.writeFileSync(headersPath, headersContent + serviceWorkerRule);
          } else if (serviceWorkerRule) {
            const userHeaders = fs.readFileSync(headersPath, "utf8");
            const merged = appendHeadersRule(userHeaders, serviceWorkerRule);
            if (merged !== userHeaders) fs.writeFileSync(headersPath, merged);
          }

          // Keep Vite build metadata (the `.vite/` manifests) out of the
          // deployed asset bundle. The Cloudflare ASSETS binding serves any
          // uploaded file matching the request path BEFORE the Worker runs, so
          // without this the build/SSR manifests would be publicly fetchable at
          // `/.vite/manifest.json` — leaking the source-file → chunk mapping and
          // unlinked route paths. The Node prod server blocks `/.vite/` for the
          // same reason (server/static-file-cache.ts); `.assetsignore` is the
          // Cloudflare-side equivalent.
          ensureAssetsIgnore(clientDir);
        },
      },
    },
    // Handle `import x from '*.wasm?module'` — see
    // src/plugins/wasm-module-import.ts. Fixes #1351.
    createWasmModuleImportPlugin(),
    // `resolveAlias` keys mapped to `false` — see src/plugins/empty-alias.ts.
    createEmptyAliasPlugin(() => nextConfig?.emptyAliases ?? []),
    // `@next/mdx`'s provider import source — see src/plugins/mdx-import-source.ts.
    createMdxImportSourcePlugin(() => root),
    // `experimental.concurrentRouterQueue` — see src/plugins/concurrent-router-queue.ts.
    createConcurrentRouterQueuePlugin(() => nextConfig?.concurrentRouterQueue === true),
    // `navigator.serviceWorker.register(new URL(..., import.meta.url))` —
    // see src/plugins/service-worker.ts.
    createServiceWorkerPlugin({
      getBasePath: () => nextConfig?.basePath ?? "",
      getWorkerPlugins: (mainConfig) => [
        ...(appWorkerPlugins?.() ?? []),
        ...workerBundlePlugins(mainConfig),
      ],
    }),
    // `with { type: "json" }` on extensionless targets, and Turbopack's
    // `type: "text"` / `type: "bytes"` — see
    // src/plugins/json-import-attributes.ts (cloudflare/vinext#3757).
    createJsonImportAttributesPlugin({
      isBytesImportEnabled: () => nextConfig?.turbopackImportTypeBytes === true,
    }),
    createOgHarfbuzzPlugin({ isWorkerTarget: () => hasCloudflarePlugin }),
    {
      // @vercel/og WASM patch — universal (workerd + Node.js)
      //
      // @vercel/og/dist/index.edge.js uses two WASM modules that need special handling:
      //
      // 1. YOGA WASM: yoga-layout embeds its WASM as a base64 data URL and instantiates
      //    it via WebAssembly.instantiate(bytes). workerd forbids this — WASM must be
      //    loaded as a pre-compiled WebAssembly.Module via the module system.
      //
      // 2. RESVG WASM: imported as `import resvg_wasm from "./resvg.wasm?module"` which
      //    only works on workerd. Node.js can't import WASM files as ESM modules.
      //
      // Fix: replace all static WASM imports with dynamic imports that try the ?module
      // path (for workerd) and fall back to compiling from bytes (for Node.js). This
      // produces a single build output that runs on both runtimes.
      name: "vinext:og-font-patch",
      enforce: "pre" as const,
      transform: {
        filter: { id: /@vercel\/og.*index\.edge\.js/ },
        handler(code: string, id: string) {
          let result = code;
          // The compiled module a `?module` import yields, as a promise. Only
          // workerd loads `?module` (the Cloudflare plugin resolves it); an
          // Edge-runtime route of a Node server also gets this edge bundle,
          // and there nothing could resolve the import at build time, so the
          // loaders go straight to their disk-read fallback.
          const moduleImport = (file: string) =>
            hasCloudflarePlugin
              ? `import("./${file}?module").then(function(m) { return m.default; })`
              : `Promise.reject(new Error("No ?module import outside workerd"))`;

          // ── Yoga WASM: dynamic import + disk-read fallback ──────────────────────────
          // yoga-layout's emscripten bundle sets H to a data URL containing the yoga WASM,
          // then later calls WebAssembly.instantiate(bytes, imports), which workerd rejects.
          // Emscripten supports a custom h2.instantiateWasm(imports, callback) escape hatch.
          //
          // Strategy: try dynamic import("./yoga.wasm?module") for workerd (pre-compiled
          // module), fall back to reading the .wasm file from disk + WebAssembly.instantiate
          // for Node.js. We read from disk rather than inlining base64 so the bundle ships
          // exactly one physical copy of the WASM (the emitted ?module asset); the disk
          // fallback is wired to that same file by vinext:og-assets. This mirrors the resvg
          // handling below and keeps the dedup platform-agnostic.
          const YOGA_DATA_URL_RE =
            /H = "data:application\/octet-stream;base64,([A-Za-z0-9+/]+=*)";/;
          const yogaMatch = YOGA_DATA_URL_RE.exec(result);
          if (yogaMatch) {
            const yogaBase64 = yogaMatch[1];
            const distDir = path.dirname(id);
            const yogaWasmPath = path.join(distDir, "yoga.wasm");
            // Write yoga.wasm to disk idempotently at transform time (Node.js side)
            // so the ?module dynamic import can resolve it on workerd builds.
            if (!fs.existsSync(yogaWasmPath)) {
              fs.writeFileSync(yogaWasmPath, Buffer.from(yogaBase64, "base64"));
            }
            // Disable the data-URL branch so emscripten doesn't try to instantiate from bytes
            result = result.replace(yogaMatch[0], `H = "";`);
            // Patch the loadYoga call site to inject instantiateWasm with universal handler.
            // WebAssembly.instantiate(Module, imports) → Instance (workerd path)
            // WebAssembly.instantiate(bytes, imports)  → { module, instance } (Node.js path)
            //
            // Note: new URL("./yoga.wasm", import.meta.url) MUST live inside the Node.js
            // branch (the else), never at the top level. In workerd, import.meta.url is
            // "worker" (not a valid URL base), so new URL(..., "worker") throws TypeError.
            // The else branch only runs on Node.js where the ?module import failed and
            // import.meta.url is a file:// URL.
            const YOGA_CALL = `yoga_wasm_base64_esm_default()`;
            const YOGA_CALL_PATCHED = [
              `yoga_wasm_base64_esm_default({ instantiateWasm: function(imports, callback) {`,
              `  __vi_yoga_mod.then(function(mod) {`,
              `    if (mod) {`,
              `      WebAssembly.instantiate(mod, imports).then(function(inst) { callback(inst); });`,
              `    } else {`,
              `      Promise.all([import("node:fs"), import("node:url")]).then(function(mods) {`,
              `        var p = mods[1].fileURLToPath(new URL("./yoga.wasm", import.meta.url));`,
              `        return mods[0].promises.readFile(p).then(function(bytes) {`,
              `          return WebAssembly.instantiate(bytes, imports).then(function(r) { callback(r.instance); });`,
              `        });`,
              `      });`,
              `    }`,
              `  });`,
              `  return {};`,
              `} })`,
            ].join("\n");
            result = result.replace(YOGA_CALL, YOGA_CALL_PATCHED);
            // Prepend dynamic import (no static import — Node.js safe). On Node.js the
            // ?module import fails and resolves to null, triggering the disk-read fallback.
            const yogaPreamble = [
              `var __vi_yoga_mod = ${moduleImport("yoga.wasm")}.catch(function() { return null; });`,
            ].join("\n");
            result = yogaPreamble + "\n" + result;
          }

          // ── Resvg WASM: dynamic import + disk fallback ──────────────────────────────
          // The edge entry has `import resvg_wasm from "./resvg.wasm?module"` which is a
          // static ESM import that only works on workerd. Node.js fails because the WASM
          // binary's emscripten imports (module "a") can't be resolved as npm packages.
          //
          // Strategy: replace the static import with a dynamic import for workerd, falling
          // back to reading the .wasm file from disk + WebAssembly.compile for Node.js.
          // Resvg WASM is ~1.3MB so we read from disk instead of inlining base64.
          const RESVG_STATIC_IMPORT_RE =
            /import\s+resvg_wasm\s+from\s+["']\.\/resvg\.wasm\?module["']\s*;?/;
          const resvgMatch = RESVG_STATIC_IMPORT_RE.exec(result);
          if (resvgMatch) {
            // Note: new URL("./resvg.wasm", import.meta.url) MUST be inside the catch handler,
            // not at the top level. In workerd, import.meta.url is "worker" (not a valid URL
            // base), so new URL(..., "worker") throws TypeError at module load time.
            // The catch block only runs on Node.js where import.meta.url is a file:// URL.
            const resvgLoader = [
              `var resvg_wasm = ${moduleImport("resvg.wasm")}.catch(function() {`,
              `  return Promise.all([import("node:fs"), import("node:url")]).then(function(mods) {`,
              `    var p = mods[1].fileURLToPath(new URL("./resvg.wasm", import.meta.url));`,
              `    return mods[0].promises.readFile(p).then(function(buf) { return WebAssembly.compile(buf); });`,
              `  });`,
              `});`,
            ].join("\n");
            result = result.replace(resvgMatch[0], resvgLoader);
          }

          // ── Yoga WASM in @vercel/og 1.x: static `?module` import ────────────────────
          // 1.x no longer embeds yoga as a data URL; the edge entry imports
          // `./yoga.wasm?module` and hands the compiled module to satori's init.
          // A Worker keeps that import (the Cloudflare plugin resolves it). An
          // Edge-runtime route of a Node server also gets the edge entry, and
          // there nothing loads `?module`: compile the same file from disk, as
          // the Node entry reads its WASM. vinext:og-assets points this
          // `new URL("./yoga.wasm", ...)` at the copy beside the server output.
          const YOGA_STATIC_IMPORT_RE =
            /import\s+yoga_wasm\s+from\s+["']\.\/yoga\.wasm\?module["']\s*;?/;
          const yogaImportMatch = hasCloudflarePlugin ? null : YOGA_STATIC_IMPORT_RE.exec(result);
          if (yogaImportMatch) {
            result = result.replace(
              yogaImportMatch[0],
              [
                `import { readFileSync as __vi_yoga_readFileSync } from "node:fs";`,
                `var yoga_wasm = new WebAssembly.Module(__vi_yoga_readFileSync(new URL("./yoga.wasm", import.meta.url)));`,
              ].join("\n"),
            );
          }

          if (result === code) return null;
          return { code: result, map: null };
        },
      },
    },
  ];

  if (cacheAdapterBuildOutputs.length > 0) {
    plugins.push({
      name: "vinext:cache-adapter-build-output",
      apply: "build",
      enforce: "post",
      writeBundle: {
        sequential: true,
        order: "post",
        async handler(outputOptions) {
          if (!outputOptions.dir) return;
          const config = this.environment?.config;
          if (!config) return;

          const build = { plugins: config.plugins };
          const buildRoot = config.root ?? process.cwd();
          const outDir = path.resolve(buildRoot, outputOptions.dir);
          const loadedEntries = serverEntryKindsByEnvironment.get(this.environment?.name ?? "");
          const isPrimaryServerOutput = Boolean(
            loadedEntries?.has(RESOLVED_RSC_ENTRY) ||
            loadedEntries?.has(RESOLVED_APP_REQUEST_ENTRY) ||
            loadedEntries?.has(RESOLVED_APP_RESPONSE_ENTRY) ||
            loadedEntries?.has(RESOLVED_PAGES_REQUEST_ENTRY) ||
            loadedEntries?.has(RESOLVED_PAGES_RESPONSE_ENTRY) ||
            (loadedEntries?.has(RESOLVED_SERVER_ENTRY) &&
              !loadedEntries.has(RESOLVED_APP_SSR_ENTRY)),
          );
          for (const output of cacheAdapterBuildOutputs) {
            if (output.matchesBuild && !output.matchesBuild(build)) continue;
            await output.finalizeBuildOutput?.({
              root: buildRoot,
              outDir,
              isPrimaryServerOutput,
            });
          }
        },
      },
    });
  }

  // Append auto-injected RSC plugins if applicable
  if (rscPluginPromise) {
    plugins.push(rscPluginPromise);
  }
  if (earlyAppDirExists) {
    plugins.push(
      createActionOwnerManifestPlugin({
        canonicalizeModuleId: canonicalize,
        async getManager(config) {
          const rscPluginModule = await rscPluginModulePromise;
          return rscPluginModule?.getPluginApi(config)?.manager;
        },
        getRoutes: () => rscActionOwnerRoutes ?? [],
        getSharedRoots: () => rscActionOwnerSharedRoots,
        outputRootExternals,
        onComplete() {
          rscActionOwnerRoutes = null;
          rscActionOwnerSharedRoots = [];
          clientReferenceRoutes = null;
          clientReferenceAlwaysRenderedFiles = [];
          clientReferenceRoutelessFiles = [];
        },
      }),
    );
    plugins.push(
      createFontOwnerManifestPlugin({
        canonicalizeModuleId: canonicalize,
        async getManager(config) {
          const rscPluginModule = await rscPluginModulePromise;
          return rscPluginModule?.getPluginApi(config)?.manager;
        },
        getRoutes: () => fontOwnerRoutes,
        getAlwaysRenderedFiles: () => clientReferenceAlwaysRenderedFiles,
        getRoutelessFiles: () => clientReferenceRoutelessFiles,
        getGlobalNotFoundFiles: () => fontOwnerGlobalNotFoundFiles,
        ownerKeys: fontOwnerKeys,
        outputRootExternals,
      }),
    );
    plugins.push(createScanBuildCssPlugin());
    plugins.push(
      createPureCssChunkPreloadsPlugin({
        async getManager(config) {
          const rscPluginModule = await rscPluginModulePromise;
          return rscPluginModule?.getPluginApi(config)?.manager;
        },
      }),
    );
  }
  if (rscPluginPromise) {
    plugins.push(createRscReferenceValidationNormalizerPlugin());
    plugins.push(createRscClientPackageProxyRecoveryPlugin());
    // "use client" modules compiled to CommonJS — see src/plugins/cjs-use-client.ts.
    plugins.push(...createCommonJsUseClientPlugins());
    plugins.push(
      createRscClientReferenceLoadersPlugin({
        onClientReferenceModules(modules) {
          clientReferenceModules = modules;
        },
        routes: {
          canonicalizeModuleId: canonicalize,
          getAlwaysRenderedFiles: () => clientReferenceAlwaysRenderedFiles,
          getRoutelessFiles: () => clientReferenceRoutelessFiles,
          getRoutes: () => clientReferenceRoutes,
          getSharedRoots: () => rscActionOwnerSharedRoots,
        },
        grouping: options.disableNextLikeChunking
          ? undefined
          : {
              isAlwaysLoadedClientModule(id) {
                const chunkName = appClientManualChunks(id);
                // The App Router browser entry imports the navigation runtime
                // chunk, so every App Router page loads it too.
                return (
                  chunkName === "framework" ||
                  chunkName === "vinext" ||
                  chunkName === "vinext-app-router"
                );
              },
              ownClientChunkGroups: new Set([
                ...appClientCodeSplittingConfig.groups,
                ...appOnlyClientCodeSplittingConfig.groups,
                ...clientCodeSplittingConfig.groups,
              ]),
            },
      }),
    );
  } else {
    plugins.push(createRouteClientReferencesFallbackPlugin());
    if (manualUseCachePluginPromise) plugins.push(manualUseCachePluginPromise);
    if (manualInlineServerActionPluginPromise) {
      plugins.push(manualInlineServerActionPluginPromise);
    }
  }
  plugins.push({
    name: "vinext:plain-pages-build-config",
    apply: "build",
    enforce: "post",
    config: {
      order: "post",
      handler(config) {
        if (!hasPlainPagesBuildEnvironments) return;
        if (
          config.build?.watch ||
          config.build?.ssr ||
          config.build?.lib ||
          getBuildBundlerOptions(config.build)?.input !== undefined
        ) {
          // A later config hook selected a single-build target. Remove only
          // the environments vinext supplied, leaving user environments alone.
          for (const name of ["client", "ssr"] as const) {
            if (originalPlainPagesEnvironments?.[name]) {
              config.environments![name] = originalPlainPagesEnvironments[name];
            } else {
              delete config.environments?.[name];
            }
          }
          return;
        }
        return {
          builder: { ...config.builder, sharedConfigBuild: true },
        };
      },
    },
  });
  plugins.push(createCloudflareDevModuleUrlsPlugin({ isEnabled: () => hasCloudflarePlugin }));
  plugins.push(createDeploymentIdChunkImportsPlugin(() => nextConfig?.deploymentId));
  plugins.push(buildLifecyclePlugins[1]);
  plugins.push(buildLifecyclePlugins[2]);

  return plugins;
}

/**
 * Collect all NEXT_PUBLIC_* env vars and create Vite define entries
 * so they get inlined into the client bundle.
 */
function getNextPublicEnvDefines(): Record<string, string> {
  const defines: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("NEXT_PUBLIC_") && value !== undefined) {
      defines[`process.env.${key}`] = JSON.stringify(value);
    }
  }
  return defines;
}

// matchConfigPattern is imported from config-matchers.ts and re-exported
// for tests and other consumers that import it from vinext's main entry.
// The duplicate local implementation has been removed in favor of the
// canonical config-matchers.ts version, which compiles sources with
// path-to-regexp like Next.js.

/**
 * Write a Web API Response to a Node.js ServerResponse.
 * Handles multi-value headers (Set-Cookie) correctly.
 */
async function writeWebResponseToNodeRes(
  res: import("node:http").ServerResponse,
  response: Response,
): Promise<void> {
  if (res.destroyed) {
    // The client left while the response was produced; nobody will read it.
    response.body?.cancel().catch(() => {
      /* ignore cancellation failures on discarded bodies */
    });
    return;
  }
  const nodeHeaders: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    if (key === "set-cookie" || isMiddlewareSetCookieHeader(key)) return;
    const existing = nodeHeaders[key];
    if (existing !== undefined) {
      nodeHeaders[key] = Array.isArray(existing) ? [...existing, value] : [existing, value];
    } else {
      nodeHeaders[key] = value;
    }
  });
  const cookies = response.headers.getSetCookie?.() ?? [];
  if (cookies.length > 0) nodeHeaders["set-cookie"] = cookies;

  if (response.statusText) {
    res.writeHead(response.status, response.statusText, nodeHeaders);
  } else {
    res.writeHead(response.status, nodeHeaders);
  }

  if (response.body) {
    const { Readable, pipeline } = await import("node:stream");
    const nodeStream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
    // pipeline() destroys (and so cancels) the body when the client disconnects
    // and reports that as ERR_STREAM_PREMATURE_CLOSE. A body that ends early
    // reports the same code, so record whether the client closed first.
    let clientDisconnected = false;
    res.once("close", () => {
      clientDisconnected = !res.writableFinished && !nodeStream.errored;
    });
    await new Promise<void>((resolve, reject) => {
      pipeline(nodeStream, res, (error) => {
        if (error && !(clientDisconnected && error.code === "ERR_STREAM_PREMATURE_CLOSE")) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  } else {
    res.end();
  }
}

// Public exports for static export
export { staticExportPages, staticExportApp } from "./build/static-export.js";
export type {
  StaticExportResult,
  StaticExportOptions,
  AppStaticExportOptions,
} from "./build/static-export.js";

// Public exports for driving the prerender phase from a custom build script:
// run it against an existing `vite build` output and read the per-route result
// (what rendered, what was skipped and why, the files written).
export { runPrerender } from "./build/run-prerender.js";
export type { RunPrerenderOptions } from "./build/run-prerender.js";
export type { PrerenderResult, PrerenderRouteResult } from "./build/prerender.js";

// Export NextConfig type so next.config.ts files can import it from "vinext"
// instead of "next".
export type { NextConfig } from "./config/next-config.js";
export type {
  VinextMultiStageOutput,
  VinextResponseStageDispatchOptions,
  VinextResponseStageTransport,
} from "./server/multi-stage.js";
