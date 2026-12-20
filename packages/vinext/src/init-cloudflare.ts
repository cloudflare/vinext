import fs from "node:fs";
import path from "pathslash";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import MagicString from "magic-string";
import type { ESTree } from "vite";
import { validateWorkerName, type CloudflareInitOptions } from "./init-platform.js";
import { detectProject } from "./utils/project.js";
import { isUnknownRecord } from "./utils/record.js";

const require = createRequire(import.meta.url);

export type CloudflareProjectInfo = {
  root: string;
  projectName: string;
  isAppRouter: boolean;
  hasISR: boolean;
  hasMDX: boolean;
  /** The effective Next.js config sets `output: "export"`. */
  isStaticExport?: boolean;
};

const DEFAULT_CLOUDFLARE_INIT_OPTIONS: CloudflareInitOptions = {
  dataCache: "none",
  cdnCache: "none",
  imageOptimization: "cloudflare-images",
};
const DEFAULT_VERSION_METADATA_BINDING = "CF_VERSION_METADATA";
// Run the Worker, and so middleware, before public/ files as Next.js does,
// while Workers Static Assets keeps serving the hashed build output directly.
// The second exclusion covers build output under a basePath or path-style
// assetPrefix, so adding one later does not route chunks to the Worker, which
// does not serve them.
const BUILD_OUTPUT_EXCLUSIONS = ["!/_next/static/*", "!/*/_next/static/*"];
const DEFAULT_RUN_WORKER_FIRST = ["/*", ...BUILD_OUTPUT_EXCLUSIONS];
// Serve public .html files only at their exact paths, as Next.js does. The
// default auto-trailing-slash handling redirects /file.html to /file, which then
// reaches the Worker and is not a public file.
const HTML_HANDLING = "none";
const STATIC_ASSETS_CACHE_ROUTE = "/_vinext/static-cache/*";
const RESPONSE_STORE_WRANGLER_CONFIG = "wrangler.response-store.jsonc";

const RESPONSE_STORE_BINDING = "RESPONSE_STORE";
const RESPONSE_STORE_ENTRYPOINT = "ResponseStoreService";
const RESPONSE_STORE_MAIN = "./node_modules/@cloudflare/workers-response-store/dist/service.js";
const CACHE_BODIES_BINDING = "CACHE_BODIES";
const CACHE_METADATA_BINDING = "CACHE_METADATA";
const CACHE_METADATA_CLASS = "CacheMetadata";
const CACHE_METADATA_EXPORT = { type: "durable-object", storage: "sqlite" } as const;
const CTX_EXPORTS_DEFAULT_DATE = "2025-11-17";
// Workers enables nodejs_compat by default from this compatibility date.
const NODEJS_COMPAT_DEFAULT_DATE = "2026-08-04";

export type CloudflarePlatformSetupContext = {
  root: string;
  isAppRouter: boolean;
  existingViteConfigPath?: string;
  hasCssModules?: boolean;
  isStaticExport?: boolean;
  packageManager?: string;
  today?: string;
};

export type CloudflarePlatformSetupResult = {
  generatedViteConfig: boolean;
  skippedViteConfig: boolean;
  generatedPlatformFiles: string[];
  nextSteps: string[];
  preservedExistingGenerateScopedName: boolean;
  /**
   * The built wrangler.json the legacy start and deploy scripts read, from the
   * package root. Set only by legacy Wrangler init.
   */
  workerConfigPath?: string;
};

export function validateCloudflarePlatformSetup(
  context: CloudflarePlatformSetupContext,
  cloudflare: CloudflareInitOptions,
): void {
  // Programmatic callers skip parseNameArg, so validate the name here too.
  if (cloudflare.name !== undefined) validateWorkerName(cloudflare.name);
  // The legacy setup updates the root Wrangler config, so it cannot ignore it.
  if (cloudflare.legacyWrangler && cloudflare.ignoreWranglerConfig) {
    throw new Error(
      "--ignore-wrangler-config cannot be combined with --legacy-wrangler-cloudflare-init.",
    );
  }
  if (!cloudflare.legacyWrangler) {
    const existingWrangler = cloudflare.ignoreWranglerConfig
      ? undefined
      : ["wrangler.toml", "wrangler.json", "wrangler.jsonc", RESPONSE_STORE_WRANGLER_CONFIG].find(
          (name) => fs.existsSync(path.join(context.root, name)),
        );
    if (existingWrangler) {
      throw new Error(
        `Cloudflare init cannot replace an existing Wrangler config (${existingWrangler}). Migrate its bindings to cloudflare.config.ts first, use --ignore-wrangler-config if it belongs to another Worker, or use --legacy-wrangler-cloudflare-init to keep the Wrangler setup.`,
      );
    }
    const typedConfigPath = path.join(context.root, "cloudflare.config.ts");
    if (cloudflare.cdnCache === "static-assets" && fs.existsSync(typedConfigPath)) {
      throw new Error(
        "Static Assets cache setup for an existing cloudflare.config.ts must be configured manually. " +
          "Keep its assets binding aligned with staticAssetsAdapter({ binding }) and include " +
          '"/_vinext/static-cache/*" in assets.runWorkerFirst to protect private cache files.',
      );
    }
    if (
      cloudflare.cdnCache === "response-store" &&
      (cloudflare.responseStoreMode ?? "service-binding") === "service-binding" &&
      fs.existsSync(typedConfigPath) &&
      !fs
        .readFileSync(typedConfigPath, "utf-8")
        .includes("export const responseStoreServiceBinding")
    ) {
      throw new Error(
        "The existing cloudflare.config.ts must export responseStoreServiceBinding for the Response Store auxiliary Worker. Configure it before rerunning init.",
      );
    }
    if (
      context.existingViteConfigPath &&
      cloudflare.cdnCache === "response-store" &&
      (cloudflare.responseStoreMode ?? "service-binding") === "service-binding" &&
      !fs
        .readFileSync(context.existingViteConfigPath, "utf-8")
        .includes("auxiliaryWorkers: [{ config: responseStoreServiceBinding }]")
    ) {
      throw new Error(
        "Cloudflare init with Response Store service-binding requires a fresh Vite config so the auxiliary Worker is connected. Remove the existing Vite config or configure it manually.",
      );
    }
    if (context.existingViteConfigPath) {
      const updatedConfig = updateViteConfigForCloudflare(
        context.existingViteConfigPath,
        fs.readFileSync(context.existingViteConfigPath, "utf-8"),
        {
          isAppRouter: context.isAppRouter,
          cache: cloudflare,
        },
      );
      if (context.hasCssModules) {
        updateViteConfigForCssModules(context.existingViteConfigPath, updatedConfig);
      }
    }
    return;
  }
  const tomlPath = path.join(context.root, "wrangler.toml");
  if (fs.existsSync(tomlPath)) {
    throw new Error(
      "wrangler.toml is not supported by vinext init. Convert it to wrangler.jsonc and rerun.",
    );
  }

  const wranglerPath = ["wrangler.jsonc", "wrangler.json"]
    .map((fileName) => path.join(context.root, fileName))
    .find((candidate) => fs.existsSync(candidate));
  const wranglerCode = wranglerPath ? fs.readFileSync(wranglerPath, "utf-8") : undefined;
  if (
    !wranglerCode &&
    cloudflare.cdnCache === "response-store" &&
    (cloudflare.responseStoreMode ?? "service-binding") === "service-binding" &&
    fs.existsSync(path.join(context.root, RESPONSE_STORE_WRANGLER_CONFIG))
  ) {
    readResponseStoreServiceName(context.root, {});
  }
  const updatedWranglerCode = wranglerCode
    ? updateWranglerConfigForCloudflare(wranglerCode, cloudflare, {
        root: context.root,
        isStaticExport: context.isStaticExport,
      })
    : undefined;
  const imagesBinding = updatedWranglerCode
    ? getWranglerImagesBinding(updatedWranglerCode)
    : "IMAGES";
  const assetsBinding = updatedWranglerCode
    ? getWranglerAssetsBinding(updatedWranglerCode)
    : "ASSETS";
  const assetsDirectory = updatedWranglerCode
    ? getWranglerAssetsDirectory(updatedWranglerCode)
    : "dist/client";
  const versionMetadataBinding = updatedWranglerCode
    ? getWranglerVersionMetadataBinding(updatedWranglerCode)
    : DEFAULT_VERSION_METADATA_BINDING;

  if (context.existingViteConfigPath) {
    const updatedConfig = updateViteConfigForCloudflare(
      context.existingViteConfigPath,
      fs.readFileSync(context.existingViteConfigPath, "utf-8"),
      {
        isAppRouter: context.isAppRouter,
        cache: cloudflare,
        assetsBinding,
        assetsDirectory,
        imagesBinding,
        versionMetadataBinding,
      },
    );
    if (context.hasCssModules) {
      updateViteConfigForCssModules(context.existingViteConfigPath, updatedConfig);
    }
  }
}

export function setupCloudflarePlatform(
  context: CloudflarePlatformSetupContext,
  cloudflare: CloudflareInitOptions,
): CloudflarePlatformSetupResult {
  if (!cloudflare.legacyWrangler) return setupCfPlatform(context, cloudflare);
  const projectInfo = detectCloudflareProject(context.root, cloudflare);
  const wranglerPath = ["wrangler.jsonc", "wrangler.json"]
    .map((fileName) => path.join(context.root, fileName))
    .find((candidate) => fs.existsSync(candidate));
  const wranglerCode = wranglerPath ? fs.readFileSync(wranglerPath, "utf-8") : undefined;
  const updatedWranglerCode = wranglerCode
    ? updateWranglerConfigForCloudflare(wranglerCode, cloudflare, {
        root: context.root,
        isStaticExport: context.isStaticExport,
      })
    : undefined;
  const imagesBinding = updatedWranglerCode
    ? getWranglerImagesBinding(updatedWranglerCode)
    : "IMAGES";
  const assetsBinding = updatedWranglerCode
    ? getWranglerAssetsBinding(updatedWranglerCode)
    : "ASSETS";
  const assetsDirectory = updatedWranglerCode
    ? getWranglerAssetsDirectory(updatedWranglerCode)
    : "dist/client";
  const versionMetadataBinding = updatedWranglerCode
    ? getWranglerVersionMetadataBinding(updatedWranglerCode)
    : DEFAULT_VERSION_METADATA_BINDING;

  let generatedViteConfig = false;
  let skippedViteConfig = false;
  let preservedExistingGenerateScopedName = false;
  const viteConfigWarnings: string[] = [];
  // App Router's rsc environment and a generated Pages Router config both build
  // the Worker to dist/server; an existing Pages Router config reports its own.
  const workerOutput: { dir?: string } = {};
  if (context.existingViteConfigPath) {
    const currentConfig = fs.readFileSync(context.existingViteConfigPath, "utf-8");
    let updatedConfig = updateViteConfigForCloudflare(
      context.existingViteConfigPath,
      currentConfig,
      {
        isAppRouter: context.isAppRouter,
        cache: cloudflare,
        assetsBinding,
        assetsDirectory,
        imagesBinding,
        versionMetadataBinding,
        warnings: viteConfigWarnings,
        workerOutput,
      },
    );
    if (context.hasCssModules) {
      const cssUpdate = updateViteConfigForCssModules(
        context.existingViteConfigPath,
        updatedConfig,
      );
      updatedConfig = cssUpdate.code;
      preservedExistingGenerateScopedName = cssUpdate.preservedExistingGenerateScopedName;
    }
    if (updatedConfig !== currentConfig) {
      fs.writeFileSync(context.existingViteConfigPath, updatedConfig, "utf-8");
      generatedViteConfig = true;
    } else {
      skippedViteConfig = true;
    }
  } else {
    const configContent = context.isAppRouter
      ? generateAppRouterViteConfig(
          projectInfo,
          cloudflare,
          imagesBinding,
          versionMetadataBinding,
          false,
          assetsBinding,
          assetsDirectory,
          context.hasCssModules,
        )
      : generatePagesRouterViteConfig(
          cloudflare,
          imagesBinding,
          versionMetadataBinding,
          false,
          context.hasCssModules,
          assetsBinding,
          assetsDirectory,
        );
    fs.writeFileSync(path.join(context.root, "vite.config.ts"), configContent, "utf-8");
    generatedViteConfig = true;
  }

  const generatedPlatformFiles: string[] = [];
  if (!wranglerPath) {
    fs.writeFileSync(
      path.join(context.root, "wrangler.jsonc"),
      generateWranglerConfig(
        { ...projectInfo, isStaticExport: context.isStaticExport },
        cloudflare,
        context.today,
      ),
      "utf-8",
    );
    generatedPlatformFiles.push("wrangler.jsonc");
  } else if (wranglerCode && updatedWranglerCode) {
    if (updatedWranglerCode !== wranglerCode) {
      fs.writeFileSync(wranglerPath, updatedWranglerCode, "utf-8");
      generatedPlatformFiles.push(path.basename(wranglerPath));
    }
  }

  const finalWranglerPath = wranglerPath ?? path.join(context.root, "wrangler.jsonc");
  if (
    cloudflare.cdnCache === "response-store" &&
    (cloudflare.responseStoreMode ?? "service-binding") === "service-binding"
  ) {
    const responseStorePath = path.join(
      path.dirname(finalWranglerPath),
      RESPONSE_STORE_WRANGLER_CONFIG,
    );
    if (!fs.existsSync(responseStorePath)) {
      fs.writeFileSync(
        responseStorePath,
        generateResponseStoreWranglerConfig(
          fs.readFileSync(finalWranglerPath, "utf-8"),
          context.root,
        ),
        "utf-8",
      );
      generatedPlatformFiles.push(
        path.relative(context.root, responseStorePath) || RESPONSE_STORE_WRANGLER_CONFIG,
      );
    }
  }
  // Warn only when this run chose the entry: an existing `main` is the app's own.
  const wroteWorkerEntry = !wranglerCode || !findTopLevelJsonProperty(wranglerCode, "main");
  const nextSteps: string[] = wroteWorkerEntry
    ? workerEntryWarning(context.root, context.isStaticExport)
    : [];
  nextSteps.push(...viteConfigWarnings);
  if (
    cloudflare.cdnCache === "response-store" &&
    (cloudflare.responseStoreMode ?? "service-binding") === "service-binding"
  ) {
    nextSteps.push(
      "Deploy Workers Response Store before deploying the application:",
      `   ${context.packageManager ?? "npm"} run deploy:response-store`,
    );
  }
  if (cloudflare.prerender && cloudflare.cdnCache !== "static-assets") {
    nextSteps.push(
      "Pre-rendered routes are built, but Cloudflare deploys do not serve them.",
      "   Use the Static Assets cache to serve them, or cache warming to fill another cache.",
    );
  }

  return {
    generatedViteConfig,
    skippedViteConfig,
    generatedPlatformFiles,
    nextSteps,
    preservedExistingGenerateScopedName,
    workerConfigPath: `${workerOutput.dir ?? LEGACY_PAGES_WORKER_OUT_DIR}/wrangler.json`,
  };
}

/**
 * The existing config that keeps its own Worker name, if `--name` was given.
 * Init doesn't rename the Worker in an existing config, so callers warn instead.
 */
export function findConfigKeepingWorkerName(
  root: string,
  cloudflare: CloudflareInitOptions,
): string | undefined {
  if (cloudflare.name === undefined) return undefined;
  return (
    cloudflare.legacyWrangler ? ["wrangler.jsonc", "wrangler.json"] : ["cloudflare.config.ts"]
  ).find((name) => fs.existsSync(path.join(root, name)));
}

function detectCloudflareProject(root: string, cloudflare: CloudflareInitOptions) {
  const projectInfo = detectProject(root);
  return cloudflare.name ? { ...projectInfo, projectName: cloudflare.name } : projectInfo;
}

function setupCfPlatform(
  context: CloudflarePlatformSetupContext,
  cloudflare: CloudflareInitOptions,
): CloudflarePlatformSetupResult {
  const projectInfo = detectCloudflareProject(context.root, cloudflare);
  const serviceBinding =
    cloudflare.cdnCache === "response-store" &&
    (cloudflare.responseStoreMode ?? "service-binding") === "service-binding";
  let generatedViteConfig = false;
  let preservedExistingGenerateScopedName = false;
  if (context.existingViteConfigPath) {
    const current = fs.readFileSync(context.existingViteConfigPath, "utf-8");
    let updated = updateViteConfigForCloudflare(context.existingViteConfigPath, current, {
      isAppRouter: context.isAppRouter,
      cache: cloudflare,
    });
    if (context.hasCssModules) {
      const cssUpdate = updateViteConfigForCssModules(context.existingViteConfigPath, updated);
      updated = cssUpdate.code;
      preservedExistingGenerateScopedName = cssUpdate.preservedExistingGenerateScopedName;
    }
    if (updated !== current) {
      fs.writeFileSync(context.existingViteConfigPath, updated, "utf-8");
      generatedViteConfig = true;
    }
  } else {
    const viteConfig = context.isAppRouter
      ? generateAppRouterViteConfig(
          projectInfo,
          cloudflare,
          "IMAGES",
          DEFAULT_VERSION_METADATA_BINDING,
          serviceBinding,
          "ASSETS",
          "dist/client",
          context.hasCssModules,
        )
      : generatePagesRouterViteConfig(
          cloudflare,
          "IMAGES",
          DEFAULT_VERSION_METADATA_BINDING,
          serviceBinding,
          context.hasCssModules,
        );
    fs.writeFileSync(path.join(context.root, "vite.config.ts"), viteConfig, "utf-8");
    generatedViteConfig = true;
  }

  const configPath = path.join(context.root, "cloudflare.config.ts");
  const generatedPlatformFiles: string[] = [];
  const nextSteps: string[] = [];
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(
      configPath,
      generateTypedCloudflareConfig(
        { ...projectInfo, isStaticExport: context.isStaticExport },
        cloudflare,
        context.today,
      ),
    );
    generatedPlatformFiles.push("cloudflare.config.ts");
    nextSteps.push(...workerEntryWarning(context.root, context.isStaticExport));
  }
  if (serviceBinding) {
    nextSteps.push(
      "After `vinext build`, deploy the Response Store Worker explicitly (and repeat when its code/config changes):",
      `   ${context.packageManager ?? "npm"} run deploy:response-store`,
      "vinext-cloudflare deploy only deploys the application Worker.",
    );
  }
  if (cloudflare.prerender && cloudflare.cdnCache !== "static-assets") {
    nextSteps.push(
      "Pre-rendered routes are built, but Cloudflare deploys do not serve them.",
      "   Use the Static Assets cache to serve them, or cache warming to fill another cache.",
    );
  }
  nextSteps.push(
    'For TypeScript, add ".cloudflare/types" to the include list in tsconfig.json.',
    "Worker types are generated during dev/build; run `cf workers types` before standalone type-checks.",
  );
  return {
    generatedViteConfig,
    skippedViteConfig: !generatedViteConfig,
    generatedPlatformFiles,
    nextSteps,
    preservedExistingGenerateScopedName,
  };
}

function generateTypedCloudflareConfig(
  info: CloudflareProjectInfo,
  options: CloudflareInitOptions,
  today = new Date().toISOString().split("T")[0],
): string {
  const serviceBinding =
    options.cdnCache === "response-store" &&
    (options.responseStoreMode ?? "service-binding") === "service-binding";
  const selfContained = options.cdnCache === "response-store" && !serviceBinding;
  const workersCache = options.cdnCache === "workers-cache";
  const helper = serviceBinding
    ? "createWorkersResponseStoreServiceBindingConfig"
    : selfContained
      ? "createWorkersResponseStoreSelfContainedConfig"
      : workersCache
        ? "createWorkersCacheConfig"
        : undefined;
  const imports = [
    `import { bindings, defineConfig, defineWorker } from "cf/config";`,
    ...(helper ? [`import { ${helper} } from "@vinext/cloudflare/cache/config";`] : []),
  ];
  const responseStoreName = compactResourceName(info.projectName, "-response-store", 63);
  const bucket = serviceBinding
    ? compactResourceName(responseStoreName, "-cache-bodies", 63)
    : compactResourceName(info.projectName, "-response-store-cache-bodies", 63);
  const shared = serviceBinding
    ? `const responseStore = await ${helper}({
  worker: {
    name: ${JSON.stringify(responseStoreName)},
    compatibilityDate: ${JSON.stringify(today)},
  },
  bucket: ${JSON.stringify(bucket)},
});

export const responseStoreServiceBinding = responseStore.serviceBindingWorker;

`
    : selfContained
      ? `const cache = await ${helper}({
  worker: ${JSON.stringify(info.projectName)},
  bucket: ${JSON.stringify(bucket)},
});

`
      : workersCache
        ? `const cache = await ${helper}();\n\n`
        : "";
  const cacheSpread = serviceBinding
    ? "responseStore.applicationWorker"
    : helper
      ? "cache"
      : undefined;
  const envBindings = [
    ...(cacheSpread ? [`...${cacheSpread}.env`] : []),
    "ASSETS: bindings.assets()",
    ...(options.imageOptimization === "cloudflare-images" ? ["IMAGES: bindings.images()"] : []),
    ...(options.dataCache === "kv" ? ["VINEXT_KV_CACHE: bindings.kv()"] : []),
  ];
  const routing = defaultAssetRouting(info, options);
  const assetLines = [
    ...(routing.htmlHandling ? [`htmlHandling: ${JSON.stringify(routing.htmlHandling)}`] : []),
    'notFoundHandling: "none"',
    ...(routing.runWorkerFirst
      ? [
          `runWorkerFirst: [${routing.runWorkerFirst.map((pattern) => JSON.stringify(pattern)).join(", ")}]`,
        ]
      : []),
  ];
  return `${imports.join("\n")}

${shared}export default defineConfig({
  worker: defineWorker({
    ${cacheSpread ? `...${cacheSpread},\n    ` : ""}name: ${JSON.stringify(info.projectName)},
    entrypoint: ${JSON.stringify(resolveWorkerEntry(info.root))},
    compatibilityDate: ${JSON.stringify(today)},
    assets: {
      ${assetLines.join(",\n      ")},
    },
    env: {
      ${envBindings.join(",\n      ")},
    },
  }),
});
`;
}

/**
 * `main` is what makes a Wrangler config a Worker rather than a static-assets
 * project. A custom `worker/index.*` wins when present; otherwise the
 * router-selected entry resolves to the App or Pages Router handler at build
 * time.
 */
function resolveWorkerEntry(root: string): string {
  if (fs.existsSync(path.join(root, "worker", "index.ts"))) return "./worker/index.ts";
  if (fs.existsSync(path.join(root, "worker", "index.js"))) return "./worker/index.js";
  return "vinext/server/fetch-handler";
}

/**
 * A `worker/index.*` that never reaches vinext's handler (say, a migrated Vite
 * SPA's API Worker) answers every page route itself, so each one 404s (#4460).
 */
function workerEntryWarning(root: string, isStaticExport: boolean | undefined): string[] {
  // A static export serves its pages asset-first, so the Worker never sees them.
  if (isStaticExport) return [];
  const entry = resolveWorkerEntry(root);
  if (entry === "vinext/server/fetch-handler") return [];
  const source = fs.readFileSync(path.join(root, entry), "utf-8");
  if (source.includes("vinext/server/fetch-handler")) return [];
  return [
    `Warning: ${entry.slice(2)} does not import vinext/server/fetch-handler. As the Worker entry`,
    "   it must hand requests to vinext, or every page 404s. Otherwise point the Worker entry",
    "   (entrypoint in cloudflare.config.ts, or main in wrangler.jsonc) at vinext/server/fetch-handler.",
  ];
}

/**
 * Next.js runs no middleware for a static export, and an export with
 * `trailingSlash` relies on the default html_handling to serve `/about/` from
 * `about/index.html`, so export apps keep asset-first serving.
 */
function defaultAssetRouting(
  info: Pick<CloudflareProjectInfo, "isStaticExport">,
  options: Partial<Pick<CloudflareInitOptions, "cdnCache">>,
): { htmlHandling?: typeof HTML_HANDLING; runWorkerFirst?: string[] } {
  if (!info.isStaticExport) {
    return { htmlHandling: HTML_HANDLING, runWorkerFirst: DEFAULT_RUN_WORKER_FIRST };
  }
  return options.cdnCache === "static-assets"
    ? { runWorkerFirst: [STATIC_ASSETS_CACHE_ROUTE] }
    : {};
}

// Cloudflare deployment scaffolding belongs to `vinext init`.
export function generateWranglerConfig(
  info: CloudflareProjectInfo,
  options: CloudflareInitOptions = DEFAULT_CLOUDFLARE_INIT_OPTIONS,
  today = new Date().toISOString().split("T")[0],
): string {
  const workerEntry = resolveWorkerEntry(info.root);
  const routing = defaultAssetRouting(info, options);

  const config: Record<string, unknown> = {
    $schema: "node_modules/wrangler/config-schema.json",
    name: info.projectName,
    compatibility_date: today,
    main: workerEntry,
    assets: {
      directory: "dist/client",
      ...(routing.htmlHandling ? { html_handling: routing.htmlHandling } : {}),
      not_found_handling: "none",
      binding: "ASSETS",
      ...(routing.runWorkerFirst ? { run_worker_first: routing.runWorkerFirst } : {}),
    },
  };

  if (options.cdnCache === "workers-cache") {
    config.version_metadata = { binding: DEFAULT_VERSION_METADATA_BINDING };
  }

  if (options.imageOptimization === "cloudflare-images") {
    config.images = { binding: "IMAGES" };
  }

  if (options.dataCache === "kv") {
    config.kv_namespaces = [
      {
        binding: "VINEXT_KV_CACHE",
      },
    ];
  }

  const code = `${JSON.stringify(config, null, 2)}\n`;
  if (options.cdnCache !== "response-store") return code;

  const configured = configureResponseStoreWrangler(
    code,
    config,
    options.responseStoreMode ?? "service-binding",
    info.root,
  );
  return `${JSON.stringify(JSON.parse(configured), null, 2)}\n`;
}

function stripJsonComments(code: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < code.length; index++) {
    const char = code[index];
    const next = code[index + 1];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === "/" && next === "/") {
      while (index < code.length && code[index] !== "\n") index++;
      output += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < code.length && !(code[index] === "*" && code[index + 1] === "/")) {
        output += code[index] === "\n" ? "\n" : " ";
        index++;
      }
      index++;
      continue;
    }
    output += char;
  }
  return output.replace(/,\s*([}\]])/g, "$1");
}

/** Offset of the first JSONC token in `code`, after whitespace and comments. */
function skipJsonWhitespaceAndComments(code: string): number {
  let index = 0;
  while (index < code.length) {
    if (/\s/.test(code[index])) index++;
    else if (code.startsWith("//", index)) {
      const lineEnd = code.indexOf("\n", index);
      index = lineEnd === -1 ? code.length : lineEnd;
    } else if (code.startsWith("/*", index)) {
      const commentEnd = code.indexOf("*/", index + 2);
      index = commentEnd === -1 ? code.length : commentEnd + 2;
    } else break;
  }
  return index;
}

function findTopLevelJsonProperty(
  code: string,
  name: string,
): { valueStart: number; valueEnd: number } | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < code.length; index++) {
    const char = code[index];
    const next = code[index + 1];
    if (lineComment) {
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        index++;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === "/" && next === "/") {
      lineComment = true;
      index++;
      continue;
    }
    if (char === "/" && next === "*") {
      blockComment = true;
      index++;
      continue;
    }
    if (char === '"') {
      inString = true;
      let value = "";
      index++;
      for (; index < code.length; index++) {
        const stringChar = code[index];
        if (stringChar === "\\") {
          value += stringChar + (code[++index] ?? "");
        } else if (stringChar === '"') {
          inString = false;
          break;
        } else value += stringChar;
      }
      if (depth !== 1 || value !== name) continue;
      let cursor = index + 1;
      while (/\s/.test(code[cursor] ?? "")) cursor++;
      if (code[cursor] !== ":") continue;
      cursor++;
      while (/\s/.test(code[cursor] ?? "")) cursor++;
      const valueStart = cursor;
      let valueDepth = 0;
      let valueString = false;
      let valueEscaped = false;
      let valueLineComment = false;
      let valueBlockComment = false;
      for (; cursor < code.length; cursor++) {
        const valueChar = code[cursor];
        const valueNext = code[cursor + 1];
        if (valueLineComment) {
          if (valueChar === "\n") valueLineComment = false;
          continue;
        }
        if (valueBlockComment) {
          if (valueChar === "*" && valueNext === "/") {
            valueBlockComment = false;
            cursor++;
          }
          continue;
        }
        if (valueString) {
          if (valueEscaped) valueEscaped = false;
          else if (valueChar === "\\") valueEscaped = true;
          else if (valueChar === '"') valueString = false;
          continue;
        }
        if (valueChar === "/" && valueNext === "/") {
          valueLineComment = true;
          cursor++;
        } else if (valueChar === "/" && valueNext === "*") {
          valueBlockComment = true;
          cursor++;
        } else if (valueChar === '"') valueString = true;
        else if (valueChar === "{" || valueChar === "[") valueDepth++;
        else if (valueChar === "}" || valueChar === "]") {
          if (valueDepth === 0) return { valueStart, valueEnd: cursor };
          valueDepth--;
          if (valueDepth === 0) return { valueStart, valueEnd: cursor + 1 };
        } else if (valueChar === "," && valueDepth === 0) {
          return { valueStart, valueEnd: cursor };
        }
      }
      return { valueStart, valueEnd: cursor };
    }
    if (char === "{") depth++;
    else if (char === "}") depth--;
  }
  return null;
}

function appendTopLevelJsonProperty(code: string, property: string): string {
  const closing = code.lastIndexOf("}");
  if (closing < 0) throw new Error("Could not find the root object in Wrangler config.");
  const before = code.slice(0, closing);
  const structuralBefore = stripJsonComments(before);
  const needsComma = !/,\s*$/.test(structuralBefore) && !/{\s*$/.test(structuralBefore);
  return `${before}${needsComma ? "," : ""}\n${property}\n${code.slice(closing)}`;
}

function setTopLevelJsonProperty(code: string, name: string, value: unknown): string {
  const property = findTopLevelJsonProperty(code, name);
  const serialized = JSON.stringify(value);
  if (!property) {
    return appendTopLevelJsonProperty(code, `  ${JSON.stringify(name)}: ${serialized}`);
  }
  return `${code.slice(0, property.valueStart)}${serialized}${code.slice(property.valueEnd)}`;
}

export function compactResourceName(name: string, suffix: string, maxLength: number): string {
  const fullName = `${name}${suffix}`;
  if (fullName.length <= maxLength) return fullName;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${name.slice(0, maxLength - suffix.length - hash.length - 1)}-${hash}${suffix}`;
}

function isCacheMetadataExport(value: unknown): boolean {
  return (
    isUnknownRecord(value) &&
    value.type === CACHE_METADATA_EXPORT.type &&
    value.storage === CACHE_METADATA_EXPORT.storage
  );
}

function readResponseStoreServiceName(root: string, appConfig: Record<string, unknown>): string {
  const responseStorePath = path.join(root, RESPONSE_STORE_WRANGLER_CONFIG);
  if (fs.existsSync(responseStorePath)) {
    let responseStoreConfig: unknown;
    try {
      responseStoreConfig = JSON.parse(
        stripJsonComments(fs.readFileSync(responseStorePath, "utf8")),
      );
    } catch (cause) {
      throw new Error(`Could not parse ${RESPONSE_STORE_WRANGLER_CONFIG}.`, { cause });
    }
    if (
      !isUnknownRecord(responseStoreConfig) ||
      typeof responseStoreConfig.name !== "string" ||
      responseStoreConfig.name.length === 0
    ) {
      throw new Error(`${RESPONSE_STORE_WRANGLER_CONFIG} must contain a Worker name.`);
    }
    if (responseStoreConfig.main !== RESPONSE_STORE_MAIN) {
      throw new Error(
        `${RESPONSE_STORE_WRANGLER_CONFIG} already exists but does not use @cloudflare/workers-response-store.`,
      );
    }
    const responseStoreExport = isUnknownRecord(responseStoreConfig.exports)
      ? responseStoreConfig.exports.ResponseStoreBinding
      : undefined;
    const cacheMetadataExport = isUnknownRecord(responseStoreConfig.exports)
      ? responseStoreConfig.exports[CACHE_METADATA_CLASS]
      : undefined;
    const hasCacheBodies =
      Array.isArray(responseStoreConfig.r2_buckets) &&
      responseStoreConfig.r2_buckets.some(
        (binding) => isUnknownRecord(binding) && binding.binding === CACHE_BODIES_BINDING,
      );
    const durableBindings = isUnknownRecord(responseStoreConfig.durable_objects)
      ? responseStoreConfig.durable_objects.bindings
      : undefined;
    const hasCacheMetadata =
      Array.isArray(durableBindings) &&
      durableBindings.some(
        (binding) =>
          isUnknownRecord(binding) &&
          binding.name === CACHE_METADATA_BINDING &&
          binding.class_name === CACHE_METADATA_CLASS &&
          binding.script_name === undefined,
      );
    const hasNoMigrations =
      responseStoreConfig.migrations === undefined ||
      (Array.isArray(responseStoreConfig.migrations) &&
        responseStoreConfig.migrations.length === 0);
    if (
      (responseStoreConfig.cache !== undefined &&
        (!isUnknownRecord(responseStoreConfig.cache) ||
          typeof responseStoreConfig.cache.enabled !== "boolean")) ||
      !isUnknownRecord(responseStoreExport) ||
      !isUnknownRecord(responseStoreExport.cache) ||
      responseStoreExport.cache.enabled !== true ||
      !hasCacheBodies ||
      !hasCacheMetadata ||
      !isCacheMetadataExport(cacheMetadataExport) ||
      !hasNoMigrations
    ) {
      throw new Error(
        `${RESPONSE_STORE_WRANGLER_CONFIG} is missing required Response Store bindings.`,
      );
    }
    const compatibilityFlags = responseStoreConfig.compatibility_flags;
    if (
      compatibilityFlags !== undefined &&
      (!Array.isArray(compatibilityFlags) ||
        compatibilityFlags.some((flag) => typeof flag !== "string"))
    ) {
      throw new Error(`${RESPONSE_STORE_WRANGLER_CONFIG} has invalid compatibility flags.`);
    }
    const flags = (compatibilityFlags ?? []) as string[];
    if (
      flags.includes("disable_ctx_exports") ||
      ((typeof responseStoreConfig.compatibility_date !== "string" ||
        responseStoreConfig.compatibility_date < CTX_EXPORTS_DEFAULT_DATE) &&
        !flags.includes("enable_ctx_exports"))
    ) {
      throw new Error(
        `${RESPONSE_STORE_WRANGLER_CONFIG} must enable ctx.exports with a compatibility date on or after ${CTX_EXPORTS_DEFAULT_DATE}, or the enable_ctx_exports compatibility flag.`,
      );
    }
    return responseStoreConfig.name;
  }

  if (Array.isArray(appConfig.services)) {
    const binding = appConfig.services.find(
      (service) => isUnknownRecord(service) && service.binding === RESPONSE_STORE_BINDING,
    );
    if (
      isUnknownRecord(binding) &&
      typeof binding.service === "string" &&
      binding.service.length > 0
    ) {
      return binding.service;
    }
  }

  const appName =
    typeof appConfig.name === "string" && appConfig.name.length > 0
      ? appConfig.name
      : detectProject(root).projectName;
  return compactResourceName(appName, "-response-store", 63);
}

function configureResponseStoreWrangler(
  code: string,
  config: Record<string, unknown>,
  mode: "self-contained" | "service-binding",
  root: string,
): string {
  const flags = Array.isArray(config.compatibility_flags)
    ? config.compatibility_flags.filter((flag): flag is string => typeof flag === "string")
    : [];
  if (flags.includes("disable_ctx_exports")) {
    throw new Error("Workers Response Store requires ctx.exports to be enabled.");
  }
  if (
    (typeof config.compatibility_date !== "string" ||
      config.compatibility_date < CTX_EXPORTS_DEFAULT_DATE) &&
    !flags.includes("enable_ctx_exports")
  ) {
    code = setTopLevelJsonProperty(code, "compatibility_flags", [...flags, "enable_ctx_exports"]);
  }

  const versionMetadata = config.version_metadata;
  if (
    versionMetadata !== undefined &&
    (!isUnknownRecord(versionMetadata) ||
      versionMetadata.binding !== DEFAULT_VERSION_METADATA_BINDING)
  ) {
    throw new Error(
      `Workers Response Store requires version_metadata.binding to be ${JSON.stringify(DEFAULT_VERSION_METADATA_BINDING)}.`,
    );
  }
  code = setTopLevelJsonProperty(code, "version_metadata", {
    binding: DEFAULT_VERSION_METADATA_BINDING,
  });

  const cache = config.cache;
  if (cache !== undefined && !isUnknownRecord(cache)) {
    throw new Error("The existing Wrangler config has an invalid cache value.");
  }
  // Workers Cache runs only for entrypoints that opt in below; the default
  // entrypoint never does, so no Worker response is served from the cache
  // before the Worker runs.
  code = setTopLevelJsonProperty(code, "cache", { ...cache, enabled: false });

  const exportsConfig = config.exports;
  if (exportsConfig !== undefined && !isUnknownRecord(exportsConfig)) {
    throw new Error("The existing Wrangler config has an invalid exports value.");
  }
  const workerExports = { ...exportsConfig } as Record<string, unknown>;
  const cacheMetadataExport = workerExports[CACHE_METADATA_CLASS];
  const hasCacheMetadataExport = isCacheMetadataExport(cacheMetadataExport);
  let updateWorkerExports = mode === "self-contained";

  const services = config.services;
  if (services !== undefined && !Array.isArray(services)) {
    throw new Error("The existing Wrangler config has an invalid services value.");
  }
  const existingServices = (services ?? []) as unknown[];
  if (existingServices.some((service) => !isUnknownRecord(service))) {
    throw new Error("The existing Wrangler config has an invalid service binding.");
  }
  const responseStoreService = existingServices.find(
    (service) => (service as Record<string, unknown>).binding === RESPONSE_STORE_BINDING,
  ) as Record<string, unknown> | undefined;
  if (responseStoreService && responseStoreService.entrypoint !== RESPONSE_STORE_ENTRYPOINT) {
    throw new Error(`The ${RESPONSE_STORE_BINDING} service binding uses a different entrypoint.`);
  }

  if (mode === "service-binding") {
    const responseStoreExport = workerExports.ResponseStoreBinding;
    const hasSelfContainedResponseStore =
      isUnknownRecord(responseStoreExport) &&
      responseStoreExport.type === "worker" &&
      isUnknownRecord(responseStoreExport.cache) &&
      responseStoreExport.cache.enabled === true;
    if (responseStoreExport !== undefined && !hasSelfContainedResponseStore) {
      throw new Error(
        "The existing ResponseStoreBinding export conflicts with Workers Response Store.",
      );
    }
    if (
      hasSelfContainedResponseStore &&
      cacheMetadataExport !== undefined &&
      !hasCacheMetadataExport
    ) {
      throw new Error(
        `The existing ${CACHE_METADATA_CLASS} export conflicts with Workers Response Store.`,
      );
    }
    const hasCacheBodies =
      Array.isArray(config.r2_buckets) &&
      config.r2_buckets.some(
        (bucket) => isUnknownRecord(bucket) && bucket.binding === CACHE_BODIES_BINDING,
      );
    const durableBindings = isUnknownRecord(config.durable_objects)
      ? config.durable_objects.bindings
      : undefined;
    const hasCacheMetadata =
      Array.isArray(durableBindings) &&
      durableBindings.some(
        (binding) => isUnknownRecord(binding) && binding.name === CACHE_METADATA_BINDING,
      );
    if (!hasSelfContainedResponseStore && hasCacheBodies) {
      throw new Error(
        `${CACHE_BODIES_BINDING} is already used by an application-owned R2 binding.`,
      );
    }
    if (!hasSelfContainedResponseStore && hasCacheMetadata) {
      throw new Error(
        `${CACHE_METADATA_BINDING} is already used by an application-owned Durable Object binding.`,
      );
    }

    const serviceName = readResponseStoreServiceName(root, config);
    code = setTopLevelJsonProperty(code, "services", [
      ...existingServices.filter(
        (service) => (service as Record<string, unknown>).binding !== RESPONSE_STORE_BINDING,
      ),
      {
        ...responseStoreService,
        binding: RESPONSE_STORE_BINDING,
        service: serviceName,
        entrypoint: RESPONSE_STORE_ENTRYPOINT,
      },
    ]);
    updateWorkerExports = hasSelfContainedResponseStore;
    delete workerExports.ResponseStoreBinding;
    if (hasSelfContainedResponseStore) delete workerExports[CACHE_METADATA_CLASS];

    if (Array.isArray(config.r2_buckets)) {
      code = setTopLevelJsonProperty(
        code,
        "r2_buckets",
        config.r2_buckets.filter(
          (bucket) => !isUnknownRecord(bucket) || bucket.binding !== CACHE_BODIES_BINDING,
        ),
      );
    }
    if (isUnknownRecord(config.durable_objects) && Array.isArray(config.durable_objects.bindings)) {
      code = setTopLevelJsonProperty(code, "durable_objects", {
        ...config.durable_objects,
        bindings: config.durable_objects.bindings.filter(
          (binding) => !isUnknownRecord(binding) || binding.name !== CACHE_METADATA_BINDING,
        ),
      });
    }
  } else {
    const defaultExport = workerExports.default;
    if (defaultExport !== undefined && !isUnknownRecord(defaultExport)) {
      throw new Error("The existing Wrangler config has an invalid default export.");
    }
    workerExports.default = {
      ...defaultExport,
      type: "worker",
      cache: { enabled: false },
    };
    if (responseStoreService) {
      code = setTopLevelJsonProperty(
        code,
        "services",
        existingServices.filter(
          (service) => (service as Record<string, unknown>).binding !== RESPONSE_STORE_BINDING,
        ),
      );
    }
    for (const [name, value] of Object.entries(workerExports)) {
      if (!isUnknownRecord(value)) {
        throw new Error(`The existing Wrangler config has an invalid ${name} export.`);
      }
      if (value.type === "worker" && value.cache === undefined) {
        workerExports[name] = { ...value, cache: { enabled: false } };
      }
    }
    const responseStoreExport = workerExports.ResponseStoreBinding;
    if (responseStoreExport !== undefined && !isUnknownRecord(responseStoreExport)) {
      throw new Error("The existing Wrangler config has an invalid ResponseStoreBinding export.");
    }
    workerExports.ResponseStoreBinding = {
      ...responseStoreExport,
      type: "worker",
      cache: { enabled: true },
    };
    if (cacheMetadataExport !== undefined && !hasCacheMetadataExport) {
      throw new Error(
        `The existing ${CACHE_METADATA_CLASS} export conflicts with Workers Response Store.`,
      );
    }
    workerExports[CACHE_METADATA_CLASS] = CACHE_METADATA_EXPORT;

    const r2Buckets = config.r2_buckets;
    if (r2Buckets !== undefined && !Array.isArray(r2Buckets)) {
      throw new Error("The existing Wrangler config has an invalid r2_buckets value.");
    }
    const existingBuckets = (r2Buckets ?? []) as unknown[];
    if (existingBuckets.some((bucket) => !isUnknownRecord(bucket))) {
      throw new Error("The existing Wrangler config has an invalid R2 binding.");
    }
    if (
      !existingBuckets.some(
        (bucket) => (bucket as Record<string, unknown>).binding === CACHE_BODIES_BINDING,
      )
    ) {
      const appName =
        typeof config.name === "string" && config.name.length > 0
          ? config.name
          : detectProject(root).projectName;
      code = setTopLevelJsonProperty(code, "r2_buckets", [
        ...existingBuckets,
        {
          binding: CACHE_BODIES_BINDING,
          bucket_name: compactResourceName(appName, "-response-store-cache-bodies", 63),
        },
      ]);
    }

    const durableObjects = config.durable_objects;
    if (durableObjects !== undefined && !isUnknownRecord(durableObjects)) {
      throw new Error("The existing Wrangler config has an invalid durable_objects value.");
    }
    const durableBindings = durableObjects?.bindings;
    if (durableBindings !== undefined && !Array.isArray(durableBindings)) {
      throw new Error("The existing Wrangler config has invalid Durable Object bindings.");
    }
    const existingDurableBindings = (durableBindings ?? []) as unknown[];
    if (existingDurableBindings.some((binding) => !isUnknownRecord(binding))) {
      throw new Error("The existing Wrangler config has an invalid Durable Object binding.");
    }
    const existingMetadataBinding = existingDurableBindings.find(
      (binding) => (binding as Record<string, unknown>).name === CACHE_METADATA_BINDING,
    ) as Record<string, unknown> | undefined;
    if (
      existingMetadataBinding &&
      (existingMetadataBinding.class_name !== CACHE_METADATA_CLASS ||
        existingMetadataBinding.script_name !== undefined)
    ) {
      throw new Error(`The ${CACHE_METADATA_BINDING} Durable Object binding is incompatible.`);
    }
    code = setTopLevelJsonProperty(code, "durable_objects", {
      ...durableObjects,
      bindings: existingMetadataBinding
        ? existingDurableBindings
        : [
            ...existingDurableBindings,
            { name: CACHE_METADATA_BINDING, class_name: CACHE_METADATA_CLASS },
          ],
    });

    const migrations = config.migrations;
    if (migrations !== undefined && !Array.isArray(migrations)) {
      throw new Error("The existing Wrangler config has an invalid migrations value.");
    }
    const existingMigrations = (migrations ?? []) as unknown[];
    if (existingMigrations.some((migration) => !isUnknownRecord(migration))) {
      throw new Error("The existing Wrangler config has an invalid Durable Object migration.");
    }
    if (existingMigrations.length > 0) {
      throw new Error(
        "Self-contained Workers Response Store cannot be combined with migration-based Durable Objects. Convert the existing Durable Objects to declarative exports or use service-binding mode.",
      );
    }
  }

  return updateWorkerExports ? setTopLevelJsonProperty(code, "exports", workerExports) : code;
}

export function generateResponseStoreWranglerConfig(appWranglerCode: string, root: string): string {
  const parsedAppConfig: unknown = JSON.parse(stripJsonComments(appWranglerCode));
  const appConfig: Record<string, unknown> = isUnknownRecord(parsedAppConfig)
    ? parsedAppConfig
    : {};
  const serviceName = readResponseStoreServiceName(root, appConfig);
  const compatibilityDate =
    typeof appConfig.compatibility_date === "string"
      ? appConfig.compatibility_date
      : new Date().toISOString().split("T")[0];
  const compatibilityFlags: string[] = [];
  if (compatibilityDate < NODEJS_COMPAT_DEFAULT_DATE) {
    compatibilityFlags.push("nodejs_compat");
  }
  if (compatibilityDate < CTX_EXPORTS_DEFAULT_DATE) {
    compatibilityFlags.push("enable_ctx_exports");
  }
  return `${JSON.stringify(
    {
      $schema: "node_modules/wrangler/config-schema.json",
      name: serviceName,
      main: RESPONSE_STORE_MAIN,
      compatibility_date: compatibilityDate,
      ...(compatibilityFlags.length > 0 ? { compatibility_flags: compatibilityFlags } : {}),
      workers_dev: false,
      preview_urls: false,
      cache: { enabled: false },
      exports: {
        default: { type: "worker", cache: { enabled: false } },
        ResponseStoreBinding: { type: "worker", cache: { enabled: true } },
        [CACHE_METADATA_CLASS]: CACHE_METADATA_EXPORT,
      },
      r2_buckets: [
        {
          binding: CACHE_BODIES_BINDING,
          bucket_name: compactResourceName(serviceName, "-cache-bodies", 63),
        },
      ],
      durable_objects: {
        bindings: [{ name: CACHE_METADATA_BINDING, class_name: CACHE_METADATA_CLASS }],
      },
      ...(typeof appConfig.account_id === "string" ? { account_id: appConfig.account_id } : {}),
    },
    null,
    2,
  )}\n`;
}

export function updateWranglerConfigForCloudflare(
  code: string,
  options: CloudflareInitOptions,
  context: { root?: string; isStaticExport?: boolean } = {},
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(code));
  } catch (cause) {
    throw new Error("Could not parse the existing Wrangler JSON/JSONC config.", { cause });
  }
  if (!isUnknownRecord(parsed)) {
    throw new Error("The existing Wrangler JSON/JSONC config must be an object.");
  }
  const config = parsed;
  if (Object.hasOwn(config, "pages_build_output_dir")) {
    throw new Error(
      'The existing Wrangler config uses "pages_build_output_dir", which cannot be combined with the Worker "main" required by vinext. Remove "pages_build_output_dir" and rerun vinext init.',
    );
  }
  let output = code;
  // Without `main` and `assets` the Cloudflare plugin builds the project as
  // assets-only: the build emits no `dist/server/wrangler.json`, and the deploy
  // reports success while every route 404s. Keep these in sync with
  // `generateWranglerConfig`, which writes them on the from-scratch path.
  if (!findTopLevelJsonProperty(output, "main")) {
    const workerEntry = resolveWorkerEntry(context.root ?? process.cwd());
    output = appendTopLevelJsonProperty(output, `  "main": ${JSON.stringify(workerEntry)}`);
  }
  if (!findTopLevelJsonProperty(output, "assets")) {
    // The Static Assets cache block below adds its own route to an export app.
    const routing = defaultAssetRouting(context, {});
    const assets = JSON.stringify(
      {
        directory: "dist/client",
        ...(routing.htmlHandling ? { html_handling: routing.htmlHandling } : {}),
        not_found_handling: "none",
        binding: "ASSETS",
        ...(routing.runWorkerFirst ? { run_worker_first: routing.runWorkerFirst } : {}),
      },
      null,
      2,
    ).replaceAll("\n", "\n  ");
    output = appendTopLevelJsonProperty(output, `  "assets": ${assets}`);
  }
  if (options.cdnCache === "static-assets") {
    const assetsProperty = findTopLevelJsonProperty(output, "assets")!;
    const assets: unknown = JSON.parse(
      stripJsonComments(output.slice(assetsProperty.valueStart, assetsProperty.valueEnd)),
    );
    if (!isUnknownRecord(assets)) {
      throw new Error("The existing Wrangler config has an invalid assets value.");
    }
    const workerFirst = assets.run_worker_first;
    if (
      workerFirst !== undefined &&
      typeof workerFirst !== "boolean" &&
      !Array.isArray(workerFirst)
    ) {
      throw new Error("The existing Wrangler config has an invalid assets.run_worker_first value.");
    }
    // Exclusions override positive routes, so merely appending our private path
    // cannot guarantee that the Worker protects it when exclusions are present.
    // The default build-output exclusions cannot match the flat cache entries.
    if (
      Array.isArray(workerFirst) &&
      workerFirst.some(
        (pattern) =>
          typeof pattern !== "string" ||
          (pattern.startsWith("!") && !BUILD_OUTPUT_EXCLUSIONS.includes(pattern)),
      )
    ) {
      throw new Error(
        `Static Assets cache requires run_worker_first without exclusion patterns other than ${BUILD_OUTPUT_EXCLUSIONS.join(" and ")}. Use an array of positive path patterns, optionally with those exclusions.`,
      );
    }
    const protectedRouting =
      workerFirst === true
        ? true
        : Array.isArray(workerFirst) && workerFirst.includes("/*")
          ? workerFirst
          : [
              ...new Set([
                ...(Array.isArray(workerFirst) ? workerFirst : []),
                STATIC_ASSETS_CACHE_ROUTE,
              ]),
            ];
    if (
      typeof assets.directory !== "string" ||
      assets.directory.length === 0 ||
      typeof assets.binding !== "string" ||
      assets.binding.length === 0 ||
      JSON.stringify(workerFirst) !== JSON.stringify(protectedRouting)
    ) {
      const updatedAssets = JSON.stringify({
        ...assets,
        ...(typeof assets.directory === "string" && assets.directory.length > 0
          ? {}
          : { directory: "dist/client" }),
        ...(typeof assets.binding === "string" && assets.binding.length > 0
          ? {}
          : { binding: "ASSETS" }),
        run_worker_first: protectedRouting,
      });
      output = `${output.slice(0, assetsProperty.valueStart)}${updatedAssets}${output.slice(assetsProperty.valueEnd)}`;
    }
  }
  if (options.cdnCache === "workers-cache") {
    const versionMetadataProperty = findTopLevelJsonProperty(output, "version_metadata");
    if (!versionMetadataProperty) {
      output = appendTopLevelJsonProperty(
        output,
        `  "version_metadata": { "binding": "${DEFAULT_VERSION_METADATA_BINDING}" }`,
      );
    } else {
      const versionMetadata: unknown = JSON.parse(
        stripJsonComments(
          output.slice(versionMetadataProperty.valueStart, versionMetadataProperty.valueEnd),
        ),
      );
      if (
        !isUnknownRecord(versionMetadata) ||
        typeof versionMetadata.binding !== "string" ||
        versionMetadata.binding.length === 0
      ) {
        output = `${output.slice(0, versionMetadataProperty.valueStart)}{ "binding": "${DEFAULT_VERSION_METADATA_BINDING}" }${output.slice(versionMetadataProperty.valueEnd)}`;
      }
    }
  }
  if (options.cdnCache !== "response-store") {
    // Workers Cache runs only for entrypoints that opt in: workersCacheCdnAdapter()
    // enables its own response stage at build time. A Worker-wide cache, such
    // as one left by an earlier setup, would serve every Worker response,
    // private ones included, before the Worker runs.
    const cacheProperty = findTopLevelJsonProperty(output, "cache");
    if (cacheProperty) {
      const cacheCode = output.slice(cacheProperty.valueStart, cacheProperty.valueEnd);
      const cache = JSON.parse(stripJsonComments(cacheCode)) as unknown;
      const enabledProperty = findTopLevelJsonProperty(cacheCode, "enabled");
      const enabledToken = enabledProperty
        ? enabledProperty.valueStart +
          skipJsonWhitespaceAndComments(
            cacheCode.slice(enabledProperty.valueStart, enabledProperty.valueEnd),
          )
        : -1;
      if (
        isUnknownRecord(cache) &&
        cache.enabled === true &&
        cacheCode.startsWith("true", enabledToken)
      ) {
        // Replace only the flag so the rest of the user's cache block stays verbatim.
        const enabledStart = cacheProperty.valueStart + enabledToken;
        output = `${output.slice(0, enabledStart)}false${output.slice(enabledStart + "true".length)}`;
      }
    }
  }
  if (options.imageOptimization === "cloudflare-images") {
    const imagesProperty = findTopLevelJsonProperty(output, "images");
    if (!imagesProperty) {
      output = appendTopLevelJsonProperty(output, '  "images": { "binding": "IMAGES" }');
    } else {
      const images: unknown = JSON.parse(
        stripJsonComments(output.slice(imagesProperty.valueStart, imagesProperty.valueEnd)),
      );
      if (
        !isUnknownRecord(images) ||
        typeof images.binding !== "string" ||
        images.binding.length === 0
      ) {
        output = `${output.slice(0, imagesProperty.valueStart)}{ "binding": "IMAGES" }${output.slice(imagesProperty.valueEnd)}`;
      }
    }
  }
  if (options.dataCache === "kv") {
    const kvProperty = findTopLevelJsonProperty(output, "kv_namespaces");
    if (!kvProperty) {
      output = appendTopLevelJsonProperty(
        output,
        '  "kv_namespaces": [{ "binding": "VINEXT_KV_CACHE" }]',
      );
    } else {
      const rawValue = output.slice(kvProperty.valueStart, kvProperty.valueEnd);
      const namespaces: unknown = JSON.parse(stripJsonComments(rawValue));
      if (!Array.isArray(namespaces) || !namespaces.every(isUnknownRecord)) {
        throw new Error("The existing Wrangler config has an invalid kv_namespaces value.");
      }
      if (!namespaces.some((namespace) => namespace.binding === "VINEXT_KV_CACHE")) {
        const closing = kvProperty.valueEnd - 1;
        const content = output.slice(kvProperty.valueStart + 1, closing);
        const separator = content.trim() ? `${/,\s*$/.test(content) ? "" : ","}\n    ` : "";
        output = `${output.slice(0, closing)}${separator}{ "binding": "VINEXT_KV_CACHE" }${output.slice(closing)}`;
      }
    }
  }
  if (options.cdnCache === "response-store") {
    output = configureResponseStoreWrangler(
      output,
      config,
      options.responseStoreMode ?? "service-binding",
      context.root ?? process.cwd(),
    );
  }
  return output;
}

export function getWranglerImagesBinding(code: string): string {
  const property = findTopLevelJsonProperty(code, "images");
  if (!property) return "IMAGES";
  const images: unknown = JSON.parse(
    stripJsonComments(code.slice(property.valueStart, property.valueEnd)),
  );
  return isUnknownRecord(images) && typeof images.binding === "string" && images.binding.length > 0
    ? images.binding
    : "IMAGES";
}

function getWranglerAssetsBinding(code: string): string {
  const property = findTopLevelJsonProperty(code, "assets");
  if (!property) return "ASSETS";
  const assets: unknown = JSON.parse(
    stripJsonComments(code.slice(property.valueStart, property.valueEnd)),
  );
  return isUnknownRecord(assets) && typeof assets.binding === "string" && assets.binding.length > 0
    ? assets.binding
    : "ASSETS";
}

function getWranglerAssetsDirectory(code: string): string {
  const property = findTopLevelJsonProperty(code, "assets");
  if (!property) return "dist/client";
  const assets: unknown = JSON.parse(
    stripJsonComments(code.slice(property.valueStart, property.valueEnd)),
  );
  return isUnknownRecord(assets) &&
    typeof assets.directory === "string" &&
    assets.directory.length > 0
    ? assets.directory
    : "dist/client";
}

export function getWranglerVersionMetadataBinding(code: string): string {
  const property = findTopLevelJsonProperty(code, "version_metadata");
  if (!property) return DEFAULT_VERSION_METADATA_BINDING;
  const versionMetadata: unknown = JSON.parse(
    stripJsonComments(code.slice(property.valueStart, property.valueEnd)),
  );
  return isUnknownRecord(versionMetadata) &&
    typeof versionMetadata.binding === "string" &&
    versionMetadata.binding.length > 0
    ? versionMetadata.binding
    : DEFAULT_VERSION_METADATA_BINDING;
}

function cacheImports(options: CloudflareInitOptions): string[] {
  const imports: string[] = [];
  if (options.dataCache === "kv") {
    imports.push('import { kvDataAdapter } from "@vinext/cloudflare/cache/kv-data-adapter";');
  }
  if (options.cdnCache === "workers-cache") {
    imports.push(
      'import { workersCacheCdnAdapter } from "@vinext/cloudflare/cache/workers-cache-cdn-adapter";',
    );
  }
  if (options.cdnCache === "static-assets") {
    imports.push(
      'import { staticAssetsAdapter } from "@vinext/cloudflare/cache/static-assets-adapter";',
    );
  }
  if (options.cdnCache === "response-store") {
    imports.push(
      'import { responseStoreAdapter } from "@vinext/cloudflare/cache/response-store-adapter";',
    );
  }
  if (options.imageOptimization === "cloudflare-images") {
    imports.push('import { imagesOptimizer } from "@vinext/cloudflare/images/images-optimizer";');
  }
  return imports;
}

function vinextExpression(
  options: CloudflareInitOptions,
  binding = "vinext",
  imageBinding = "imagesOptimizer",
  imagesBinding = "IMAGES",
  versionMetadataBinding = DEFAULT_VERSION_METADATA_BINDING,
  responseStoreBinding = "responseStoreAdapter",
  assetsBinding = "ASSETS",
  assetsDirectory = "dist/client",
): string {
  const responseStore = options.cdnCache === "response-store";
  const cacheEntries: string[] = [];
  if (options.dataCache === "kv") {
    cacheEntries.push("data: kvDataAdapter()");
  }
  if (options.cdnCache === "workers-cache") {
    const adapterOptions =
      versionMetadataBinding === DEFAULT_VERSION_METADATA_BINDING
        ? ""
        : `{ versionMetadataBinding: ${JSON.stringify(versionMetadataBinding)} }`;
    cacheEntries.push(`cdn: workersCacheCdnAdapter(${adapterOptions})`);
  }
  if (options.cdnCache === "static-assets") {
    const adapterOptions =
      assetsBinding === "ASSETS" ? "" : `{ binding: ${JSON.stringify(assetsBinding)} }`;
    cacheEntries.push(`cdn: staticAssetsAdapter(${adapterOptions})`);
  }
  const optionEntries: string[] = [];
  if (responseStore) {
    optionEntries.push(
      `cache: ${responseStoreBinding}(${options.responseStoreMode === "self-contained" ? '{ mode: "self-contained" }' : ""})`,
    );
  } else if (cacheEntries.length > 0) {
    optionEntries.push(`cache: { ${cacheEntries.join(", ")} }`);
  }
  if (options.cdnCache === "static-assets" || options.prerender) {
    optionEntries.push('prerender: { routes: "*" }');
  }
  if (options.cdnCache === "static-assets") {
    if (path.normalize(assetsDirectory) !== path.normalize("dist/client")) {
      optionEntries.push(`clientOutDir: ${JSON.stringify(assetsDirectory)}`);
    }
  }
  if (options.imageOptimization === "cloudflare-images") {
    const adapterOptions =
      imagesBinding === "IMAGES" ? "" : `{ binding: ${JSON.stringify(imagesBinding)} }`;
    optionEntries.push(`images: { optimizer: ${imageBinding}(${adapterOptions}) }`);
  }
  return optionEntries.length === 0
    ? `${binding}()`
    : `${binding}({\n  ${optionEntries.join(",\n  ")},\n})`;
}

function scopedNameSource(
  indent: string,
  pathBinding = "path",
  hashBinding = "createHash",
  typescript = true,
): string {
  return `${indent}generateScopedName(${typescript ? "name: string, filename: string" : "name, filename"}) {
${indent}  const relativePath = ${pathBinding}.relative(import.meta.dirname, filename.replace(/\\?.*$/, "")).replaceAll("\\\\", "/");
${indent}  return \`_\${name}_\${${hashBinding}("sha256").update(relativePath).digest("hex").slice(0, 7)}\`;
${indent}}`;
}

export function cssModulesConfigSource(indent = "  "): string {
  return `\n${indent}css: {
${indent}  modules: {
${scopedNameSource(`${indent}    `)},
${indent}  },
${indent}},`;
}

/** Generate vite.config.ts for App Router */
export function generateAppRouterViteConfig(
  info?: CloudflareProjectInfo,
  options: CloudflareInitOptions = DEFAULT_CLOUDFLARE_INIT_OPTIONS,
  imagesBinding = "IMAGES",
  versionMetadataBinding = DEFAULT_VERSION_METADATA_BINDING,
  serviceBinding = false,
  assetsBinding = "ASSETS",
  assetsDirectory = "dist/client",
  hasCssModules = false,
): string {
  const imports: string[] = [
    `import { defineConfig } from "vite";`,
    `import vinext from "vinext";`,
    `import { cloudflare } from "@cloudflare/vite-plugin";`,
    ...(serviceBinding
      ? ['import { responseStoreServiceBinding } from "./cloudflare.config";']
      : []),
    ...cacheImports(options),
    ...(hasCssModules
      ? [
          'import { createHash } from "node:crypto";',
          'import { patchCssModules } from "vite-css-modules";',
        ]
      : []),
  ];

  if (hasCssModules) imports.push(`import path from "node:path";`);

  const plugins: string[] = [];
  if (hasCssModules) plugins.push('    patchCssModules({ exportMode: "default" }),');

  if (info?.hasMDX) {
    plugins.push(`    // vinext auto-injects @mdx-js/rollup with plugins from next.config`);
  }
  plugins.push(
    `    ${vinextExpression(
      options,
      "vinext",
      "imagesOptimizer",
      imagesBinding,
      versionMetadataBinding,
      "responseStoreAdapter",
      assetsBinding,
      assetsDirectory,
    ).replace(/\n/g, "\n    ")},`,
  );

  plugins.push(`    cloudflare({
      ${serviceBinding ? "auxiliaryWorkers: [{ config: responseStoreServiceBinding }],\n      " : ""}viteEnvironment: {
        name: "rsc",
        childEnvironments: ["ssr"],
      },
    }),`);

  return `${imports.join("\n")}

export default defineConfig({
  plugins: [
${plugins.join("\n")}
  ],${hasCssModules ? cssModulesConfigSource() : ""}
});
`;
}

/** Generate vite.config.ts for Pages Router */
export function generatePagesRouterViteConfig(
  options: CloudflareInitOptions = DEFAULT_CLOUDFLARE_INIT_OPTIONS,
  imagesBinding = "IMAGES",
  versionMetadataBinding = DEFAULT_VERSION_METADATA_BINDING,
  serviceBinding = false,
  hasCssModules = false,
  assetsBinding = "ASSETS",
  assetsDirectory = "dist/client",
): string {
  // The legacy start and deploy scripts name dist/server/wrangler.json. An
  // unpinned Worker environment is named after the Worker, and so is its output
  // directory, so pin the ssr environment to dist/server as App Router's rsc is.
  const legacy = options.legacyWrangler === true;
  const environments = [
    ...(legacy && options.cdnCache === "static-assets"
      ? [`client: { build: { outDir: ${JSON.stringify(assetsDirectory)} } }`]
      : []),
    ...(legacy ? [`ssr: { build: { outDir: "dist/server" } }`] : []),
  ];
  const cloudflareOptions = [
    ...(legacy ? ['viteEnvironment: { name: "ssr" }'] : []),
    ...(serviceBinding ? ["auxiliaryWorkers: [{ config: responseStoreServiceBinding }]"] : []),
  ];
  const imports: string[] = [
    `import { defineConfig } from "vite";`,
    `import vinext from "vinext";`,
    `import { cloudflare } from "@cloudflare/vite-plugin";`,
    ...(serviceBinding
      ? ['import { responseStoreServiceBinding } from "./cloudflare.config";']
      : []),
    ...cacheImports(options),
    ...(hasCssModules
      ? [
          'import { createHash } from "node:crypto";',
          'import { patchCssModules } from "vite-css-modules";',
        ]
      : []),
  ];

  if (hasCssModules) imports.push(`import path from "node:path";`);

  return `${imports.join("\n")}

export default defineConfig({
${environments.length > 0 ? `  environments: { ${environments.join(", ")} },\n` : ""}  plugins: [
${hasCssModules ? '    patchCssModules({ exportMode: "default" }),\n' : ""}    ${vinextExpression(
    options,
    "vinext",
    "imagesOptimizer",
    imagesBinding,
    versionMetadataBinding,
    "responseStoreAdapter",
    assetsBinding,
    assetsDirectory,
  ).replace(/\n/g, "\n    ")},
    cloudflare(${cloudflareOptions.length > 0 ? `{ ${cloudflareOptions.join(", ")} }` : ""}),
  ],${hasCssModules ? cssModulesConfigSource() : ""}
});
`;
}

type AstNode = ESTree.Node & { start: number; end: number };
type AstObject = ESTree.ObjectExpression & AstNode;
type AstProperty = Extract<AstObject["properties"][number], { type: "Property" }>;

function parseViteConfig(filePath: string, code: string): ESTree.Program {
  let parseSync: typeof import("vite").parseSync;
  try {
    ({ parseSync } = require("vite") as typeof import("vite"));
  } catch (error) {
    const maybeNodeError = error as NodeJS.ErrnoException;
    if (maybeNodeError.code === "MODULE_NOT_FOUND" && maybeNodeError.message.includes("vite")) {
      throw new Error(
        `Could not update ${path.basename(filePath)} because the "vite" package is not available to parse the existing config. Install dependencies first, or remove the existing Vite config and rerun vinext init.`,
      );
    }
    throw error;
  }
  const extension = path.extname(filePath).slice(1);
  const lang = extension === "ts" || extension === "mts" || extension === "cts" ? "ts" : "js";
  const parsed = parseSync(path.basename(filePath), code, {
    astType: "ts",
    lang,
    sourceType: "module",
  });
  const error = parsed.errors.find((diagnostic) => diagnostic.severity === "Error");
  if (error) throw new Error(`Could not parse ${path.basename(filePath)}: ${error.message}`);
  return parsed.program;
}

function propertyName(property: AstProperty): string | undefined {
  if (property.computed) return undefined;
  if (property.key.type === "Identifier") return property.key.name;
  if (property.key.type === "Literal" && typeof property.key.value === "string") {
    return property.key.value;
  }
  return undefined;
}

function findProperty(object: AstObject, name: string): AstProperty | undefined {
  return object.properties.find(
    (property): property is AstProperty =>
      property.type === "Property" && propertyName(property) === name,
  );
}

function unwrapObject(expression: ESTree.Expression): AstObject | undefined {
  if (expression.type === "ObjectExpression") return expression as AstObject;
  if (expression.type === "ParenthesizedExpression") return unwrapObject(expression.expression);
  return undefined;
}

function findVariableObject(program: ESTree.Program, name: string): AstObject | undefined {
  for (const statement of program.body) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declaration of statement.declarations) {
      if (
        declaration.id.type !== "Identifier" ||
        declaration.id.name !== name ||
        !declaration.init
      ) {
        continue;
      }
      return unwrapObject(declaration.init);
    }
  }
  return undefined;
}

function findConfigObject(program: ESTree.Program): AstObject | undefined {
  const defaultExport = program.body.find(
    (statement): statement is ESTree.ExportDefaultDeclaration =>
      statement.type === "ExportDefaultDeclaration",
  );
  if (!defaultExport) {
    for (const statement of program.body) {
      if (statement.type !== "ExpressionStatement") continue;
      const expression = statement.expression;
      if (
        expression.type !== "AssignmentExpression" ||
        expression.left.type !== "MemberExpression" ||
        expression.left.object.type !== "Identifier" ||
        expression.left.object.name !== "module" ||
        expression.left.property.type !== "Identifier" ||
        expression.left.property.name !== "exports"
      ) {
        continue;
      }
      const direct = unwrapObject(expression.right);
      if (direct) return direct;
      if (expression.right.type === "CallExpression" && expression.right.arguments.length > 0) {
        const firstArgument = expression.right.arguments[0];
        if (firstArgument.type !== "SpreadElement") return unwrapObject(firstArgument);
      }
    }
    return undefined;
  }
  if (defaultExport.declaration.type === "FunctionDeclaration") return undefined;

  const declaration = defaultExport.declaration;
  if (declaration.type === "ClassDeclaration" || declaration.type === "TSInterfaceDeclaration") {
    return undefined;
  }
  const direct = unwrapObject(declaration);
  if (direct) return direct;
  if (declaration.type === "Identifier") return findVariableObject(program, declaration.name);
  if (declaration.type !== "CallExpression" || declaration.arguments.length === 0) return undefined;

  const firstArgument = declaration.arguments[0];
  if (firstArgument.type === "SpreadElement") return undefined;
  const argumentObject = unwrapObject(firstArgument);
  if (argumentObject) return argumentObject;
  if (
    firstArgument.type !== "ArrowFunctionExpression" &&
    firstArgument.type !== "FunctionExpression"
  ) {
    return undefined;
  }

  if (!firstArgument.body) return undefined;
  if (firstArgument.body.type !== "BlockStatement") return unwrapObject(firstArgument.body);
  const returnStatement = firstArgument.body.body.find(
    (statement): statement is ESTree.ReturnStatement => statement.type === "ReturnStatement",
  );
  return returnStatement?.argument ? unwrapObject(returnStatement.argument) : undefined;
}

function importInsertionOffset(program: ESTree.Program): number {
  let offset = 0;
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") break;
    offset = (statement as AstNode).end;
  }
  return offset;
}

function collectPatternBindings(pattern: ESTree.Node, bindings: Set<string>): void {
  if (pattern.type === "Identifier") {
    bindings.add(pattern.name);
    return;
  }
  if (pattern.type === "RestElement") {
    collectPatternBindings(pattern.argument, bindings);
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    collectPatternBindings(pattern.left, bindings);
    return;
  }
  if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements) {
      if (element) collectPatternBindings(element, bindings);
    }
    return;
  }
  if (pattern.type !== "ObjectPattern") return;
  for (const property of pattern.properties) {
    if (property.type === "RestElement") collectPatternBindings(property.argument, bindings);
    else collectPatternBindings(property.value, bindings);
  }
}

function collectTopLevelBindings(program: ESTree.Program): Set<string> {
  const bindings = new Set<string>();
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) bindings.add(specifier.local.name);
      continue;
    }
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (!declaration) continue;
    if (declaration.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        collectPatternBindings(declarator.id, bindings);
      }
    } else if (
      (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") &&
      declaration.id
    ) {
      bindings.add(declaration.id.name);
    } else if (declaration.type === "TSEnumDeclaration") {
      bindings.add(declaration.id.name);
    } else if (declaration.type === "TSModuleDeclaration" && declaration.id.type === "Identifier") {
      bindings.add(declaration.id.name);
    }
  }
  return bindings;
}

function allocateBinding(bindings: Set<string>, preferred: string): string {
  if (!bindings.has(preferred)) {
    bindings.add(preferred);
    return preferred;
  }
  let suffix = 2;
  while (bindings.has(`${preferred}${suffix}`)) suffix++;
  const binding = `${preferred}${suffix}`;
  bindings.add(binding);
  return binding;
}

function findImportedBinding(
  program: ESTree.Program,
  source: string,
  imported: string,
): string | undefined {
  for (const statement of program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.importKind === "type" ||
      statement.source.value !== source
    )
      continue;
    for (const specifier of statement.specifiers) {
      if (
        specifier.type === "ImportSpecifier" &&
        specifier.importKind !== "type" &&
        specifier.imported.type === "Identifier" &&
        specifier.imported.name === imported
      ) {
        return specifier.local.name;
      }
    }
  }
  return undefined;
}

function quoteImportSource(program: ESTree.Program, source: string): string {
  const firstImport = program.body.find(
    (statement): statement is ESTree.ImportDeclaration => statement.type === "ImportDeclaration",
  );
  return firstImport?.source.raw?.startsWith("'")
    ? `'${source.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`
    : JSON.stringify(source);
}

function ensureNamedImport(
  program: ESTree.Program,
  output: MagicString,
  source: string,
  imported: string,
  binding: string,
): string {
  const existing = findImportedBinding(program, source, imported);
  if (existing) return existing;

  const declaration = program.body.find(
    (statement): statement is ESTree.ImportDeclaration =>
      statement.type === "ImportDeclaration" &&
      statement.importKind !== "type" &&
      statement.source.value === source,
  );
  if (declaration) {
    const named = declaration.specifiers.filter(
      (specifier): specifier is ESTree.ImportSpecifier => specifier.type === "ImportSpecifier",
    );
    if (named.length > 0) {
      const specifier = binding === imported ? imported : `${imported} as ${binding}`;
      output.appendLeft((named[named.length - 1] as AstNode).end, `, ${specifier}`);
      return binding;
    }
  }

  const offset = importInsertionOffset(program);
  const specifier = binding === imported ? imported : `${imported} as ${binding}`;
  const sourceText = `import { ${specifier} } from ${quoteImportSource(program, source)};`;
  output.appendLeft(offset, offset === 0 ? `${sourceText}\n` : `\n${sourceText}`);
  return binding;
}

function ensureDefaultImport(
  program: ESTree.Program,
  output: MagicString,
  source: string,
  binding: string,
): string {
  const declaration = program.body.find(
    (statement): statement is ESTree.ImportDeclaration =>
      statement.type === "ImportDeclaration" &&
      statement.importKind !== "type" &&
      statement.source.value === source,
  );
  const existing = declaration?.specifiers.find(
    (specifier): specifier is ESTree.ImportDefaultSpecifier =>
      specifier.type === "ImportDefaultSpecifier",
  );
  if (existing) return existing.local.name;

  const offset = importInsertionOffset(program);
  const sourceText = `import ${binding} from ${quoteImportSource(program, source)};`;
  output.appendLeft(offset, offset === 0 ? `${sourceText}\n` : `\n${sourceText}`);
  return binding;
}

function findRequiredBinding(
  program: ESTree.Program,
  source: string,
  imported: string,
): string | undefined {
  for (const statement of program.body) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declaration of statement.declarations) {
      if (
        !declaration.init ||
        declaration.init.type !== "CallExpression" ||
        declaration.init.callee.type !== "Identifier" ||
        declaration.init.callee.name !== "require" ||
        declaration.init.arguments[0]?.type !== "Literal" ||
        declaration.init.arguments[0].value !== source
      ) {
        continue;
      }
      if (imported === "default" && declaration.id.type === "Identifier") {
        return declaration.id.name;
      }
      if (declaration.id.type !== "ObjectPattern") continue;
      for (const property of declaration.id.properties) {
        if (
          property.type === "Property" &&
          property.key.type === "Identifier" &&
          property.key.name === imported &&
          property.value.type === "Identifier"
        ) {
          return property.value.name;
        }
      }
    }
  }
  return undefined;
}

function requireInsertionOffset(program: ESTree.Program): number {
  let offset = 0;
  for (const statement of program.body) {
    if (statement.type !== "VariableDeclaration") break;
    offset = (statement as AstNode).end;
  }
  return offset;
}

function ensureNamedRequire(
  program: ESTree.Program,
  output: MagicString,
  source: string,
  imported: string,
  binding: string,
): string {
  const existing = findRequiredBinding(program, source, imported);
  if (existing) return existing;
  const offset = requireInsertionOffset(program);
  const property = binding === imported ? imported : `${imported}: ${binding}`;
  const sourceText = `const { ${property} } = require(${JSON.stringify(source)});`;
  output.appendLeft(offset, offset === 0 ? `${sourceText}\n` : `\n${sourceText}`);
  return binding;
}

function ensureDefaultRequire(
  program: ESTree.Program,
  output: MagicString,
  source: string,
  binding: string,
): string {
  const existing = findRequiredBinding(program, source, "default");
  if (existing) return existing;
  const offset = requireInsertionOffset(program);
  const sourceText = `const ${binding} = require(${JSON.stringify(source)});`;
  output.appendLeft(offset, offset === 0 ? `${sourceText}\n` : `\n${sourceText}`);
  return binding;
}

const insertedCommas = new WeakMap<MagicString, Set<number>>();

function insertObjectProperty(
  output: MagicString,
  object: AstObject,
  source: string,
  code: string,
): void {
  const offset = object.end - 1;
  const lastProperty = object.properties.at(-1) as AstNode | undefined;
  if (lastProperty) {
    const gap = code.slice(lastProperty.end, offset);
    if (
      !endsWithCommaIgnoringWhitespaceAndComments(gap) &&
      !insertedCommas.get(output)?.has(lastProperty.end)
    ) {
      if (/^[ \t]+$/.test(gap)) output.update(lastProperty.end, offset, ",");
      else output.appendLeft(lastProperty.end, ",");
      const offsets = insertedCommas.get(output) ?? new Set<number>();
      offsets.add(lastProperty.end);
      insertedCommas.set(output, offsets);
    }
  }
  output.appendLeft(offset, `\n${source}\n`);
}

function formatInlineConfig(filePath: string, code: string, originalCode: string): string {
  if (code === originalCode) return code;
  const config = findConfigObject(parseViteConfig(filePath, code));
  if (!config || config.properties.length === 0) return code;

  const output = new MagicString(code);
  const lineStart = code.lastIndexOf("\n", config.start) + 1;
  const indent = code.slice(lineStart, config.start).match(/^[ \t]*/)?.[0] ?? "";
  const properties = config.properties as AstNode[];
  const first = properties[0];
  const opening = code.slice(config.start + 1, first.start);
  if (/^[ \t]*$/.test(opening)) {
    if (opening) output.update(config.start + 1, first.start, `\n${indent}  `);
    else output.appendLeft(first.start, `\n${indent}  `);
  }
  for (let index = 1; index < properties.length; index++) {
    const previous = properties[index - 1];
    const current = properties[index];
    const gap = code.slice(previous.end, current.start);
    if (/^,[ \t]*$/.test(gap)) {
      output.update(previous.end, current.start, `,\n${indent}  `);
    }
  }
  const last = properties.at(-1)!;
  const closing = code.slice(last.end, config.end - 1);
  if (/^,?[ \t]*$/.test(closing)) {
    const replacement = `${closing.includes(",") ? "," : ""}\n${indent}`;
    if (closing) output.update(last.end, config.end - 1, replacement);
    else output.appendLeft(last.end, replacement);
  }
  return output.toString();
}

function endsWithCommaIgnoringWhitespaceAndComments(code: string): boolean {
  let index = 0;
  let lastToken = "";
  while (index < code.length) {
    const char = code[index];
    const next = code[index + 1];
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (char === "/" && next === "/") {
      index += 2;
      while (index < code.length && code[index] !== "\n") index++;
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < code.length && !(code[index] === "*" && code[index + 1] === "/")) {
        index++;
      }
      index += 2;
      continue;
    }
    lastToken = char;
    index++;
  }
  return lastToken === ",";
}

function cloudflarePluginExpression(
  isAppRouter: boolean,
  binding: string,
  pinPagesWorkerEnvironment: boolean,
): string {
  if (isAppRouter) {
    return `${binding}({\n  viteEnvironment: {\n    name: "rsc",\n    childEnvironments: ["ssr"],\n  },\n})`;
  }
  return pinPagesWorkerEnvironment
    ? `${binding}({ viteEnvironment: { name: "ssr" } })`
    : `${binding}()`;
}

const LEGACY_PAGES_WORKER_OUT_DIR = "dist/server";
const LEGACY_PAGES_WORKER_OUT_DIR_KEYS = ["environments", "ssr", "build", "outDir"];

const LEGACY_PAGES_WORKER_OUT_DIR_WARNING = [
  "Your Vite config does not build the Cloudflare Worker to dist/server, where the",
  "   generated start and deploy scripts read its wrangler.json. Point their --config at",
  '   the wrangler.json the build writes, or use cloudflare({ viteEnvironment: { name: "ssr" } })',
  '   with environments.ssr.build.outDir set to "dist/server". A Vite root other than this',
  "   package's directory moves that outDir with it, and moves where the Cloudflare plugin",
  "   looks for wrangler.jsonc (set the plugin's configPath to reach it).",
];

/** Computed or spread keys hide which properties an object literal really sets. */
function hasDynamicProperties(object: AstObject): boolean {
  return object.properties.some(
    (property) => property.type === "SpreadElement" || property.computed,
  );
}

/**
 * Which Vite environment an existing cloudflare() call builds the Worker in:
 * "ssr" when it statically names it, "unnamed" when it sets no viteEnvironment
 * (so init can name it, as it does for the App Router), and "other" for any
 * other name or options init can't read.
 */
function cloudflareCallWorkerEnvironment(call: ESTree.CallExpression): "ssr" | "unnamed" | "other" {
  const options = call.arguments[0];
  if (!options) return "unnamed";
  if (options.type !== "ObjectExpression") return "other";
  const optionsObject = options as AstObject;
  if (hasDynamicProperties(optionsObject)) return "other";
  const viteEnvironment = optionsObject.properties.filter(
    (property): property is AstProperty =>
      property.type === "Property" && propertyName(property) === "viteEnvironment",
  );
  if (viteEnvironment.length === 0) return "unnamed";
  if (viteEnvironment.length > 1) return "other";
  const environment = unwrapObject(viteEnvironment[0].value as ESTree.Expression);
  if (!environment || hasDynamicProperties(environment)) return "other";
  const name = environment.properties.filter(
    (property): property is AstProperty =>
      property.type === "Property" && propertyName(property) === "name",
  );
  return name.length === 1 && name[0].value.type === "Literal" && name[0].value.value === "ssr"
    ? "ssr"
    : "other";
}

/**
 * Whether the config leaves Vite's `root` at the package directory: absent, or
 * a literal naming it. Any other root moves where the build writes, and where
 * the Cloudflare plugin looks for the wrangler config init writes beside the
 * package's own files, so init can't pin the Worker for the legacy scripts.
 */
function hasPackageRoot(config: AstObject): boolean {
  const root = config.properties.filter(
    (property): property is AstProperty =>
      property.type === "Property" && propertyName(property) === "root",
  );
  if (root.length === 0) return true;
  if (root.length > 1) return false;
  const value = root[0].value;
  return (
    value.type === "Literal" &&
    typeof value.value === "string" &&
    path.normalize(value.value || ".").replace(/\/+$/, "") === "."
  );
}

/**
 * Whether the config leaves Vite's top-level build.outDir at dist, the directory
 * that holds dist/server: absent, or a literal naming it. Two-stage cache warming
 * deploys only a generated config under that directory.
 */
function hasDefaultBuildOutDir(config: AstObject): boolean {
  if (hasDynamicProperties(config)) return false;
  const build = config.properties.filter(
    (property): property is AstProperty =>
      property.type === "Property" && propertyName(property) === "build",
  );
  if (build.length === 0) return true;
  if (build.length > 1) return false;
  const buildObject = unwrapObject(build[0].value as ESTree.Expression);
  if (!buildObject || hasDynamicProperties(buildObject)) return false;
  const outDir = buildObject.properties.filter(
    (property): property is AstProperty =>
      property.type === "Property" && propertyName(property) === "outDir",
  );
  if (outDir.length === 0) return true;
  if (outDir.length > 1) return false;
  const value = outDir[0].value;
  return (
    value.type === "Literal" &&
    typeof value.value === "string" &&
    path.normalize(value.value).replace(/\/+$/, "") === "dist"
  );
}

type LegacyPagesWorkerOutDirPlan =
  | { kind: "present"; dir: string }
  | { kind: "insert"; object: AstObject; index: number }
  | { kind: "unsupported" };

/**
 * Where the pinned Pages Router Worker environment builds, as a path from the
 * package directory, where the legacy start and deploy scripts run. A literal
 * environments.ssr.build.outDir is kept ("present", with the directory the
 * scripts must read), and a missing one is set to dist/server. A root other
 * than the package directory, or an outDir or environments shape init can't
 * read statically, is unsupported.
 */
function planLegacyPagesWorkerOutDir(
  config: AstObject,
  warmCdnCache: boolean,
): LegacyPagesWorkerOutDirPlan {
  if (!hasPackageRoot(config)) return { kind: "unsupported" };
  // Two-stage cache warming only deploys a generated config under the top-level
  // Vite build directory (resolveGeneratedWranglerArtifact), so dist/server only
  // works for a warmed deploy while that directory stays dist.
  if (warmCdnCache && !hasDefaultBuildOutDir(config)) return { kind: "unsupported" };
  const keys = LEGACY_PAGES_WORKER_OUT_DIR_KEYS;
  let object = config;
  for (let index = 0; index < keys.length; index++) {
    if (hasDynamicProperties(object)) return { kind: "unsupported" };
    const matches = object.properties.filter(
      (property): property is AstProperty =>
        property.type === "Property" && propertyName(property) === keys[index],
    );
    if (matches.length === 0) return { kind: "insert", object, index };
    if (matches.length > 1) return { kind: "unsupported" };
    const value = matches[0].value;
    if (index === keys.length - 1) {
      if (value.type !== "Literal" || typeof value.value !== "string") {
        return { kind: "unsupported" };
      }
      if (path.isAbsolute(value.value)) return { kind: "unsupported" };
      const dir = path.normalize(value.value).replace(/\/+$/, "");
      // Two-stage cache warming only deploys the generated config under the
      // Vite build directory (resolveGeneratedWranglerArtifact), so a warmed
      // deploy keeps dist/server. The scripts name the directory unquoted (and a
      // leading dash would read as an option), and the package root would put
      // the built wrangler.json beside the app's own.
      if (warmCdnCache && dir !== LEGACY_PAGES_WORKER_OUT_DIR) return { kind: "unsupported" };
      return dir && dir !== "." && /^[\w@./][\w@./-]*$/.test(dir)
        ? { kind: "present", dir }
        : { kind: "unsupported" };
    }
    const next = unwrapObject(value as ESTree.Expression);
    if (!next) return { kind: "unsupported" };
    object = next;
  }
  return { kind: "unsupported" };
}

/**
 * Adds a property to an object literal: inline on a one-line object, unless
 * another insertion (such as the plugins init adds) already put a comma after
 * its last property, and on a line of its own otherwise.
 */
function insertStaticProperty(
  output: MagicString,
  object: AstObject,
  entry: string,
  code: string,
): void {
  const last = object.properties.at(-1) as AstNode | undefined;
  if (
    last &&
    !code.slice(object.start, object.end).includes("\n") &&
    !endsWithCommaIgnoringWhitespaceAndComments(code.slice(last.end, object.end - 1)) &&
    !insertedCommas.get(output)?.has(last.end)
  ) {
    output.appendLeft(last.end, `, ${entry}`);
    return;
  }
  const indent =
    code
      .slice(0, object.start)
      .split("\n")
      .at(-1)
      ?.match(/^[ \t]*/)?.[0] ?? "";
  insertObjectProperty(output, object, `${indent}  ${entry},`, code);
}

function insertLegacyPagesWorkerOutDir(
  output: MagicString,
  { object, index }: { object: AstObject; index: number },
  code: string,
): void {
  const keys = LEGACY_PAGES_WORKER_OUT_DIR_KEYS;
  const value = keys
    .slice(index + 1)
    .reduceRight(
      (inner, key) => `{ ${key}: ${inner} }`,
      JSON.stringify(LEGACY_PAGES_WORKER_OUT_DIR),
    );
  insertStaticProperty(output, object, `${keys[index]}: ${value}`, code);
}

/** Names the ssr Worker environment on a cloudflare() call that sets none. */
function pinCloudflareCallToSsr(
  output: MagicString,
  call: ESTree.CallExpression & AstNode,
  code: string,
): void {
  const entry = 'viteEnvironment: { name: "ssr" }';
  const options = call.arguments[0];
  if (!options) {
    output.appendLeft(call.end - 1, `{ ${entry} }`);
    return;
  }
  insertStaticProperty(output, options as AstObject, entry, code);
}

/**
 * An existing bare `cloudflare()` call is left as-is by `ensurePlugins`, which
 * only adds plugins that are absent. For the App Router that silently drops
 * `viteEnvironment`, so the RSC environment never runs in workerd.
 */
function ensureCloudflareViteEnvironment(
  output: MagicString,
  config: AstObject,
  binding: string,
  isAppRouter: boolean,
  code: string,
): void {
  if (!isAppRouter) return;
  const call = findPluginCall(config, binding);
  if (!call) return;
  const viteEnvironment = `viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] }`;
  const firstArgument = call.arguments[0];
  if (!firstArgument) {
    output.appendLeft(call.end - 1, `{ ${viteEnvironment} }`);
    return;
  }
  if (firstArgument.type === "SpreadElement" || firstArgument.type !== "ObjectExpression") {
    throw new Error(
      "The cloudflare() plugin options must be a static object for vinext init to configure the App Router Vite environment.",
    );
  }
  const argumentObject = firstArgument as AstObject;
  const viteEnvironmentProperties = argumentObject.properties.filter(
    (property): property is AstProperty =>
      property.type === "Property" && propertyName(property) === "viteEnvironment",
  );
  const existingViteEnvironment = viteEnvironmentProperties.at(-1);
  if (existingViteEnvironment) {
    const propertyIndex = argumentObject.properties.lastIndexOf(existingViteEnvironment);
    if (
      argumentObject.properties
        .slice(propertyIndex + 1)
        .some((property) => property.type === "SpreadElement")
    ) {
      throw new Error(
        "The cloudflare() viteEnvironment option must appear after any spread properties so vinext init can verify it.",
      );
    }
    if (existingViteEnvironment.value.type !== "ObjectExpression") {
      throw new Error(
        'The cloudflare() viteEnvironment option must be a static object with name: "rsc" and childEnvironments containing "ssr".',
      );
    }
    const environmentObject = existingViteEnvironment.value as AstObject;
    const nameProperties = environmentObject.properties.filter(
      (property): property is AstProperty =>
        property.type === "Property" && propertyName(property) === "name",
    );
    const childEnvironmentProperties = environmentObject.properties.filter(
      (property): property is AstProperty =>
        property.type === "Property" && propertyName(property) === "childEnvironments",
    );
    const name = nameProperties[0];
    const childEnvironments = childEnvironmentProperties[0];
    const hasAmbiguousProperties =
      environmentObject.properties.some((property) => property.type === "SpreadElement") ||
      nameProperties.length !== 1 ||
      childEnvironmentProperties.length !== 1;
    const hasRequiredName = name?.value.type === "Literal" && name.value.value === "rsc";
    const hasRequiredChild =
      childEnvironments?.value.type === "ArrayExpression" &&
      childEnvironments.value.elements.some(
        (element) => element?.type === "Literal" && element.value === "ssr",
      );
    if (hasAmbiguousProperties || !hasRequiredName || !hasRequiredChild) {
      throw new Error(
        'The cloudflare() viteEnvironment option must statically set name: "rsc" and include "ssr" in childEnvironments.',
      );
    }
    return;
  }
  const callIndent =
    code
      .slice(0, (call as AstNode).start)
      .split("\n")
      .at(-1)
      ?.match(/^\s*/)?.[0] ?? "";
  insertObjectProperty(output, argumentObject, `${callIndent}  ${viteEnvironment},`, code);
}

function findPluginCall(
  config: AstObject,
  binding: string,
): (ESTree.CallExpression & AstNode) | undefined {
  const plugins = findProperty(config, "plugins");
  if (!plugins || plugins.value.type !== "ArrayExpression") return undefined;
  return plugins.value.elements.find(
    (element): element is ESTree.CallExpression & AstNode =>
      element?.type === "CallExpression" &&
      element.callee.type === "Identifier" &&
      element.callee.name === binding,
  );
}

function getVinextCacheSlot(
  call: (ESTree.CallExpression & AstNode) | undefined,
  name: "data" | "cdn",
): AstProperty | undefined {
  const firstArgument = call?.arguments[0];
  if (
    !firstArgument ||
    firstArgument.type === "SpreadElement" ||
    firstArgument.type !== "ObjectExpression"
  ) {
    return undefined;
  }
  const cache = findProperty(firstArgument as AstObject, "cache");
  if (cache?.value.type !== "ObjectExpression") return undefined;
  return findProperty(cache.value as AstObject, name);
}

function getVinextCacheOption(
  call: (ESTree.CallExpression & AstNode) | undefined,
): AstProperty | undefined {
  const firstArgument = call?.arguments[0];
  if (
    !firstArgument ||
    firstArgument.type === "SpreadElement" ||
    firstArgument.type !== "ObjectExpression"
  ) {
    return undefined;
  }
  return findProperty(firstArgument as AstObject, "cache");
}

function hasVinextCacheSlot(
  call: (ESTree.CallExpression & AstNode) | undefined,
  name: "data" | "cdn",
): boolean {
  return Boolean(getVinextCacheSlot(call, name));
}

function getVinextImageOptimizer(
  call: (ESTree.CallExpression & AstNode) | undefined,
): AstProperty | undefined {
  const firstArgument = call?.arguments[0];
  if (
    !firstArgument ||
    firstArgument.type === "SpreadElement" ||
    firstArgument.type !== "ObjectExpression"
  ) {
    return undefined;
  }
  const images = findProperty(firstArgument as AstObject, "images");
  if (images?.value.type !== "ObjectExpression") return undefined;
  return findProperty(images.value as AstObject, "optimizer");
}

function isUsableImageOptimizer(property: AstProperty | undefined): boolean {
  if (!property) return false;
  const value = property.value as AstNode & { name?: string; value?: unknown };
  return !(
    (value.type === "Identifier" && value.name === "undefined") ||
    (value.type === "Literal" && value.value === null)
  );
}

function isImagesOptimizerCall(
  property: AstProperty | undefined,
  binding: string | undefined,
): boolean {
  return Boolean(
    property &&
    binding &&
    property.value.type === "CallExpression" &&
    property.value.callee.type === "Identifier" &&
    property.value.callee.name === binding,
  );
}

function ensureVinextCache(
  output: MagicString,
  config: AstObject,
  vinextBinding: string,
  additions: Array<{ name: "data" | "cdn"; expression: string }>,
  code: string,
): void {
  if (additions.length === 0) return;
  const call = findPluginCall(config, vinextBinding);
  if (!call) return;
  if (call.arguments.length === 0) {
    output.appendLeft(
      call.end - 1,
      `{ cache: { ${additions.map(({ name, expression }) => `${name}: ${expression}`).join(", ")} } }`,
    );
    return;
  }
  const firstArgument = call.arguments[0];
  if (firstArgument.type === "SpreadElement" || firstArgument.type !== "ObjectExpression") {
    throw new Error(
      "The vinext() plugin options must be a static object for vinext init to add cache handlers.",
    );
  }
  const optionsObject = firstArgument as AstObject;
  const cache = findProperty(optionsObject, "cache");
  if (!cache) {
    insertObjectProperty(
      output,
      optionsObject,
      `    cache: {\n${additions.map(({ name, expression }) => `      ${name}: ${expression},`).join("\n")}\n    },`,
      code,
    );
    return;
  }
  if (cache.value.type !== "ObjectExpression") {
    throw new Error(
      "The vinext() cache option must be a static object for vinext init to add cache handlers.",
    );
  }
  const cacheObject = cache.value as AstObject;
  const missing = additions.filter(({ name }) => !findProperty(cacheObject, name));
  if (missing.length > 0) {
    insertObjectProperty(
      output,
      cacheObject,
      missing.map(({ name, expression }) => `      ${name}: ${expression},`).join("\n"),
      code,
    );
  }
}

function ensureVinextResponseStore(
  output: MagicString,
  config: AstObject,
  vinextBinding: string,
  expression: string | undefined,
  code: string,
): void {
  if (!expression) return;
  const call = findPluginCall(config, vinextBinding);
  const firstArgument = call?.arguments[0];
  if (!call || !firstArgument || firstArgument.type === "SpreadElement") return;
  if (firstArgument.type !== "ObjectExpression") {
    throw new Error(
      "The vinext() plugin options must be a static object for vinext init to configure Workers Response Store.",
    );
  }
  const optionsObject = firstArgument as AstObject;
  const cache = findProperty(optionsObject, "cache");
  if (!cache) {
    insertObjectProperty(output, optionsObject, `    cache: ${expression},`, code);
  } else if (cache.value.type === "ObjectExpression" && cache.value.properties.length === 0) {
    output.overwrite((cache.value as AstNode).start, (cache.value as AstNode).end, expression);
  }
}

function ensureVinextImageOptimizer(
  output: MagicString,
  config: AstObject,
  vinextBinding: string,
  expression: string | undefined,
  code: string,
): void {
  if (!expression) return;
  const call = findPluginCall(config, vinextBinding);
  if (!call) return;
  if (call.arguments.length === 0) {
    output.appendLeft(call.end - 1, `{ images: { optimizer: ${expression} } }`);
    return;
  }
  const firstArgument = call.arguments[0];
  if (firstArgument.type === "SpreadElement" || firstArgument.type !== "ObjectExpression") {
    throw new Error(
      "The vinext() plugin options must be a static object for vinext init to configure image optimization.",
    );
  }
  const optionsObject = firstArgument as AstObject;
  const images = findProperty(optionsObject, "images");
  if (!images) {
    insertObjectProperty(output, optionsObject, `    images: { optimizer: ${expression} },`, code);
    return;
  }
  if (images.value.type !== "ObjectExpression") {
    throw new Error(
      "The vinext() images option must be a static object for vinext init to add an image optimizer.",
    );
  }
  const imagesObject = images.value as AstObject;
  const optimizer = findProperty(imagesObject, "optimizer");
  if (!optimizer) {
    insertObjectProperty(output, imagesObject, `      optimizer: ${expression},`, code);
  } else {
    output.overwrite(
      (optimizer.value as AstNode).start,
      (optimizer.value as AstNode).end,
      expression,
    );
  }
}

function ensureVinextPrerenderOptions(
  output: MagicString,
  config: AstObject,
  vinextBinding: string,
  assetsDirectory: string | undefined,
  code: string,
): void {
  const call = findPluginCall(config, vinextBinding);
  const firstArgument = call?.arguments[0];
  if (!call || !firstArgument || firstArgument.type === "SpreadElement") return;
  if (firstArgument.type !== "ObjectExpression") {
    throw new Error(
      "The vinext() plugin options must be a static object for vinext init to configure build-time prerendering.",
    );
  }
  const optionsObject = firstArgument as AstObject;
  const additions: string[] = [];
  const prerender = findProperty(optionsObject, "prerender");
  if (!prerender) {
    additions.push('    prerender: { routes: "*" },');
  } else {
    const value = prerender.value as AstNode & { name?: string; value?: unknown };
    if (
      (value.type === "Literal" && (value.value === false || value.value === null)) ||
      (value.type === "Identifier" && value.name === "undefined")
    ) {
      output.overwrite(value.start, value.end, '{ routes: "*" }');
    }
  }
  const clientOutDir = assetsDirectory && findProperty(optionsObject, "clientOutDir");
  if (assetsDirectory && !clientOutDir) {
    if (path.normalize(assetsDirectory) !== path.normalize("dist/client")) {
      additions.push(`    clientOutDir: ${JSON.stringify(assetsDirectory)},`);
    }
  } else if (assetsDirectory && clientOutDir) {
    const value = clientOutDir.value;
    if (value.type !== "Literal" || typeof value.value !== "string") {
      throw new Error(
        "The vinext() clientOutDir option must be a string literal for vinext init to align it with Wrangler assets.directory.",
      );
    }
    if (path.normalize(value.value) !== path.normalize(assetsDirectory)) {
      throw new Error(
        `The vinext() clientOutDir (${JSON.stringify(value.value)}) must match Wrangler assets.directory (${JSON.stringify(assetsDirectory)}) when using the Static Assets cache.`,
      );
    }
  }
  if (additions.length > 0) {
    insertObjectProperty(output, optionsObject, additions.join("\n"), code);
  }
}

function indentBlock(source: string, indent: string): string {
  return source
    .split("\n")
    .map((line) => `${indent}${line}`)
    .join("\n");
}

function ensurePlugins(
  output: MagicString,
  config: AstObject,
  additions: Array<{ expression: string; binding: string }>,
  code: string,
): void {
  const plugins = findProperty(config, "plugins");
  if (!plugins) {
    const expressions = additions.map(({ expression }) => indentBlock(expression, "    "));
    insertObjectProperty(output, config, `  plugins: [\n${expressions.join(",\n")},\n  ],`, code);
    return;
  }
  if (plugins.value.type !== "ArrayExpression") {
    throw new Error(
      "The Vite config's plugins option must be an array for vinext init to update it.",
    );
  }
  const array = plugins.value as ESTree.ArrayExpression & AstNode;
  const propertyIndent =
    code
      .slice(0, (plugins as AstNode).start)
      .split("\n")
      .at(-1)
      ?.match(/^[ \t]*/)?.[0] ?? "";
  const inlinePropertyIndent = code.slice(config.start, (plugins as AstNode).start).includes("\n")
    ? propertyIndent
    : `${propertyIndent}  `;
  const elementIndent = `${inlinePropertyIndent}  `;
  const missingExpressions: string[] = [];
  for (const addition of additions) {
    const alreadyConfigured = array.elements.some(
      (element) =>
        element?.type === "CallExpression" &&
        element.callee.type === "Identifier" &&
        element.callee.name === addition.binding,
    );
    if (!alreadyConfigured) missingExpressions.push(addition.expression);
  }
  if (missingExpressions.length === 0) return;

  const closingOffset = array.end - 1;
  const hasExistingElements = array.elements.some(Boolean);
  let finalElement: ESTree.ArrayExpressionElement | null = null;
  for (let index = array.elements.length - 1; index >= 0; index--) {
    if (array.elements[index] !== null) {
      finalElement = array.elements[index];
      break;
    }
  }
  const arraySuffix = code.slice(
    (finalElement as AstNode | undefined)?.end ?? array.start + 1,
    closingOffset,
  );
  const hasTrailingComma = endsWithCommaIgnoringWhitespaceAndComments(arraySuffix);
  const prefix = hasExistingElements && !hasTrailingComma ? "," : "";
  const inlineArray = !code.slice(array.start, array.end).includes("\n");
  if (inlineArray && hasExistingElements) {
    output.appendLeft(array.start + 1, `\n${elementIndent}`);
    let previousElement: ESTree.ArrayExpressionElement | null = null;
    for (const element of array.elements) {
      if (!element) continue;
      if (previousElement) {
        const gap = code.slice((previousElement as AstNode).end, (element as AstNode).start);
        const commaIndex = gap.indexOf(",");
        if (commaIndex >= 0) {
          const trivia = gap.slice(commaIndex + 1).trim();
          output.overwrite(
            (previousElement as AstNode).end,
            (element as AstNode).start,
            trivia ? `,\n${elementIndent}${trivia}\n${elementIndent}` : `,\n${elementIndent}`,
          );
        }
      }
      previousElement = element;
    }
  }
  output.appendLeft(
    closingOffset,
    `${prefix}\n${missingExpressions
      .map((expression) => indentBlock(expression, elementIndent))
      .join(",\n")},\n${inlinePropertyIndent}`,
  );
}

function simpleCssConfig(program: ESTree.Program): AstObject {
  const exported = program.body.find(
    (statement): statement is ESTree.ExportDefaultDeclaration =>
      statement.type === "ExportDefaultDeclaration",
  );
  const value = exported?.declaration;
  const direct =
    value && value.type !== "FunctionDeclaration" && value.type !== "ClassDeclaration"
      ? unwrapObject(value as ESTree.Expression)
      : undefined;
  if (direct) return direct;
  if (
    value?.type === "CallExpression" &&
    value.callee.type === "Identifier" &&
    value.callee.name === findImportedBinding(program, "vite", "defineConfig") &&
    value.arguments[0]?.type === "ObjectExpression"
  ) {
    return value.arguments[0] as AstObject;
  }
  throw new Error(
    'CSS Modules require an inline Vite config object (export default { ... } or defineConfig({ ... })). Convert a dynamic config to an inline object before running vinext init, or finish migration manually with patchCssModules({ exportMode: "default" }) and a deterministic css.modules.generateScopedName.',
  );
}

function simpleProperties(object: AstObject): void {
  const names = new Set<string>();
  for (const property of object.properties) {
    const name = property.type === "Property" ? propertyName(property) : undefined;
    if (!name || property.type !== "Property" || property.kind !== "init" || names.has(name)) {
      throw new Error(
        'CSS Modules cannot safely update Vite config spreads, computed keys, accessors, or duplicate properties. Add patchCssModules({ exportMode: "default" }) before vinext() and a deterministic css.modules.generateScopedName manually.',
      );
    }
    names.add(name);
  }
}

export function updateViteConfigForCssModules(
  filePath: string,
  code: string,
): { code: string; preservedExistingGenerateScopedName: boolean } {
  const program = parseViteConfig(filePath, code);
  const config = simpleCssConfig(program);
  simpleProperties(config);
  const css = findProperty(config, "css");
  const cssObject = css?.value.type === "ObjectExpression" ? (css.value as AstObject) : undefined;
  if (css && !cssObject) throw new Error("CSS Modules require a literal css config object.");
  if (cssObject) simpleProperties(cssObject);
  const modules = cssObject && findProperty(cssObject, "modules");
  const modulesObject =
    modules?.value.type === "ObjectExpression" ? (modules.value as AstObject) : undefined;
  if (modules && !modulesObject)
    throw new Error("CSS Modules require a literal css.modules object.");
  if (modulesObject) simpleProperties(modulesObject);
  const existingName = modulesObject && findProperty(modulesObject, "generateScopedName");
  if (existingName) {
    const value = existingName.value;
    if (
      value.type !== "FunctionExpression" &&
      value.type !== "ArrowFunctionExpression" &&
      !(
        value.type === "Literal" &&
        typeof value.value === "string" &&
        !/\[hash(?::[^\]]*)?\]/i.test(value.value)
      )
    ) {
      throw new Error(
        "CSS Modules need a deterministic generateScopedName function; replace the existing hash template or dynamic value manually.",
      );
    }
  }

  const firstOutput = new MagicString(code);
  if (!existingName) {
    const bindings = collectTopLevelBindings(program);
    const hashBinding = ensureNamedImport(
      program,
      firstOutput,
      "node:crypto",
      "createHash",
      allocateBinding(bindings, "createHash"),
    );
    const pathBinding = ensureDefaultImport(
      program,
      firstOutput,
      "node:path",
      allocateBinding(bindings, "path"),
    );
    const source = scopedNameSource(
      "      ",
      pathBinding,
      hashBinding,
      [".ts", ".mts", ".cts"].includes(path.extname(filePath)),
    );
    if (modulesObject) insertObjectProperty(firstOutput, modulesObject, `${source},`, code);
    else if (cssObject)
      insertObjectProperty(firstOutput, cssObject, `    modules: {\n${source},\n    },`, code);
    else
      insertObjectProperty(
        firstOutput,
        config,
        `  css: {\n    modules: {\n${source},\n    },\n  },`,
        code,
      );
  }

  const withCss = firstOutput.toString();
  const nextProgram = parseViteConfig(filePath, withCss);
  const nextConfig = simpleCssConfig(nextProgram);
  const plugins = findProperty(nextConfig, "plugins");
  const pluginArray = plugins?.value.type === "ArrayExpression" ? plugins.value : undefined;
  if (plugins && !pluginArray) throw new Error("CSS Modules require a literal plugins array.");
  if (pluginArray?.elements.some((element) => element?.type === "SpreadElement")) {
    throw new Error("CSS Modules cannot safely update a plugins array containing spreads.");
  }
  if (pluginArray?.elements.some((element) => element && element.type !== "CallExpression")) {
    throw new Error("CSS Modules require direct plugin calls in the plugins array.");
  }
  const existingBinding = findImportedBinding(nextProgram, "vite-css-modules", "patchCssModules");
  const namespaceBinding = nextProgram.body
    .filter(
      (statement): statement is ESTree.ImportDeclaration =>
        statement.type === "ImportDeclaration" &&
        statement.importKind !== "type" &&
        statement.source.value === "vite-css-modules",
    )
    .flatMap((statement) => statement.specifiers)
    .find(
      (specifier): specifier is ESTree.ImportNamespaceSpecifier =>
        specifier.type === "ImportNamespaceSpecifier",
    )?.local.name;
  const existingCall = pluginArray?.elements.find(
    (element) =>
      element?.type === "CallExpression" &&
      ((element.callee.type === "Identifier" &&
        element.callee.name === (existingBinding ?? "patchCssModules")) ||
        (element.callee.type === "MemberExpression" &&
          !element.callee.computed &&
          element.callee.property.type === "Identifier" &&
          element.callee.property.name === "patchCssModules")),
  );
  if (existingCall?.type === "CallExpression") {
    const callee = existingCall.callee;
    if (
      (callee.type === "Identifier" && callee.name !== existingBinding) ||
      (callee.type === "MemberExpression" &&
        (callee.object.type !== "Identifier" || callee.object.name !== namespaceBinding))
    ) {
      throw new Error(
        'Import patchCssModules from "vite-css-modules" before configuring CSS Modules.',
      );
    }
    const argument = existingCall.arguments[0];
    if (argument?.type === "ObjectExpression") simpleProperties(argument as AstObject);
    const mode =
      argument?.type === "ObjectExpression"
        ? findProperty(argument as AstObject, "exportMode")
        : undefined;
    if (
      argument?.type !== "ObjectExpression" ||
      (argument as AstObject).properties.some(
        (property) => property.type !== "Property" || property.computed,
      ) ||
      mode?.value.type !== "Literal" ||
      mode.value.value !== "default"
    ) {
      throw new Error(
        'Set the existing patchCssModules plugin to exportMode: "default" for CSS classes named "default".',
      );
    }
  } else {
    const output = new MagicString(withCss);
    const binding = ensureNamedImport(
      nextProgram,
      output,
      "vite-css-modules",
      "patchCssModules",
      allocateBinding(collectTopLevelBindings(nextProgram), "patchCssModules"),
    );
    const expression = `${binding}({ exportMode: "default" })`;
    if (!pluginArray)
      insertObjectProperty(output, nextConfig, `  plugins: [${expression}],`, withCss);
    else {
      const first = pluginArray.elements.find(Boolean);
      output.appendLeft(
        first ? (first as AstNode).start : (pluginArray as AstNode).end - 1,
        first ? `${expression}, ` : expression,
      );
    }
    const updated = output.toString();
    parseViteConfig(filePath, updated);
    return {
      code: formatInlineConfig(filePath, updated, code),
      preservedExistingGenerateScopedName: Boolean(existingName),
    };
  }
  parseViteConfig(filePath, withCss);
  return {
    code: formatInlineConfig(filePath, withCss, code),
    preservedExistingGenerateScopedName: Boolean(existingName),
  };
}

export function updateViteConfigForCloudflare(
  filePath: string,
  code: string,
  options: {
    isAppRouter: boolean;
    cache?: CloudflareInitOptions;
    assetsBinding?: string;
    assetsDirectory?: string;
    imagesBinding?: string;
    versionMetadataBinding?: string;
    /** Collects next steps for what init could not configure. */
    warnings?: string[];
    /**
     * Receives the directory, from the package root, that a legacy Pages Router
     * Worker builds to, when init could pin it. The legacy scripts read its
     * wrangler.json.
     */
    workerOutput?: { dir?: string };
  },
): string {
  const program = parseViteConfig(filePath, code);
  const cacheOptions = options.cache ?? DEFAULT_CLOUDFLARE_INIT_OPTIONS;
  const config = findConfigObject(program);
  if (!config) {
    throw new Error(
      `Could not find a static Vite config object in ${path.basename(filePath)}. Use an object export or defineConfig({...}) so vinext init can update it.`,
    );
  }

  const output = new MagicString(code);
  const commonJs = usesCommonJsViteConfig(filePath, code);
  const bindings = collectTopLevelBindings(program);
  const existingVinextBinding = commonJs
    ? findRequiredBinding(program, "vinext", "default")
    : program.body
        .filter(
          (statement): statement is ESTree.ImportDeclaration =>
            statement.type === "ImportDeclaration",
        )
        .find((statement) => statement.source.value === "vinext")
        ?.specifiers.find(
          (specifier): specifier is ESTree.ImportDefaultSpecifier =>
            specifier.type === "ImportDefaultSpecifier",
        )?.local.name;
  const vinextLocal = existingVinextBinding ?? allocateBinding(bindings, "vinext");
  const vinextBinding = commonJs
    ? ensureDefaultRequire(program, output, "vinext", vinextLocal)
    : ensureDefaultImport(program, output, "vinext", vinextLocal);
  const existingVinextCall = findPluginCall(config, vinextBinding);
  const existingImageOptimizer = getVinextImageOptimizer(existingVinextCall);
  const configureCaches = options.cache !== undefined;
  const existingCache = getVinextCacheOption(existingVinextCall);
  if (configureCaches && existingCache) {
    const cacheObject =
      existingCache.value.type === "ObjectExpression"
        ? (existingCache.value as AstObject)
        : undefined;
    if (
      (!cacheObject && cacheOptions.cdnCache !== "response-store") ||
      (cacheObject &&
        (cacheOptions.cdnCache === "none" || cacheOptions.cdnCache === "data-cache") &&
        findProperty(cacheObject, "cdn")) ||
      (cacheObject && cacheOptions.dataCache === "none" && findProperty(cacheObject, "data"))
    ) {
      throw new Error(
        "The existing vinext() cache configuration does not match the selected cache options. Remove it before rerunning vinext init.",
      );
    }
  }
  const cacheAdditions: Array<{ name: "data" | "cdn"; expression: string }> = [];
  let responseStoreExpression: string | undefined;
  let responseStoreBinding = "responseStoreAdapter";
  if (configureCaches && cacheOptions.cdnCache === "response-store") {
    const source = "@vinext/cloudflare/cache/response-store-adapter";
    const imported = "responseStoreAdapter";
    const existing = commonJs
      ? findRequiredBinding(program, source, imported)
      : findImportedBinding(program, source, imported);
    const cache = getVinextCacheOption(existingVinextCall);
    const alreadyConfigured = Boolean(
      existing &&
      cache?.value.type === "CallExpression" &&
      cache.value.callee.type === "Identifier" &&
      cache.value.callee.name === existing,
    );
    if (
      cache &&
      !alreadyConfigured &&
      !(cache.value.type === "ObjectExpression" && cache.value.properties.length === 0)
    ) {
      throw new Error(
        "The vinext() cache option is already configured. Remove it before configuring Workers Response Store.",
      );
    }
    if (
      !cache ||
      alreadyConfigured ||
      (cache.value.type === "ObjectExpression" && cache.value.properties.length === 0)
    ) {
      const local = existing ?? allocateBinding(bindings, imported);
      const binding = commonJs
        ? ensureNamedRequire(program, output, source, imported, local)
        : ensureNamedImport(program, output, source, imported, local);
      responseStoreBinding = binding;
      responseStoreExpression = `${binding}(${cacheOptions.responseStoreMode === "self-contained" ? '{ mode: "self-contained" }' : ""})`;
      if (alreadyConfigured && cache) {
        const call = cache.value as ESTree.CallExpression & AstNode;
        const argument = call.arguments[0];
        const mode = cacheOptions.responseStoreMode ?? "service-binding";
        if (!argument) {
          if (mode === "self-contained") {
            output.appendLeft(call.end - 1, '{ mode: "self-contained" }');
          }
        } else if (argument.type === "ObjectExpression") {
          const optionsObject = argument as AstObject;
          const existingMode = findProperty(optionsObject, "mode");
          if (existingMode) {
            if (existingMode.shorthand) {
              output.overwrite(
                (existingMode as AstNode).start,
                (existingMode as AstNode).end,
                `mode: ${JSON.stringify(mode)}`,
              );
            } else {
              output.overwrite(
                (existingMode.value as AstNode).start,
                (existingMode.value as AstNode).end,
                JSON.stringify(mode),
              );
            }
          } else if (mode === "self-contained") {
            insertObjectProperty(output, optionsObject, '      mode: "self-contained",', code);
          }
        } else {
          throw new Error(
            "responseStoreAdapter() options must be a static object for vinext init to update its mode.",
          );
        }
        responseStoreExpression = undefined;
      }
    }
  }
  if (cacheOptions.dataCache === "kv" && !hasVinextCacheSlot(existingVinextCall, "data")) {
    const existing = commonJs
      ? findRequiredBinding(program, "@vinext/cloudflare/cache/kv-data-adapter", "kvDataAdapter")
      : findImportedBinding(program, "@vinext/cloudflare/cache/kv-data-adapter", "kvDataAdapter");
    const local = existing ?? allocateBinding(bindings, "kvDataAdapter");
    const binding = commonJs
      ? ensureNamedRequire(
          program,
          output,
          "@vinext/cloudflare/cache/kv-data-adapter",
          "kvDataAdapter",
          local,
        )
      : ensureNamedImport(
          program,
          output,
          "@vinext/cloudflare/cache/kv-data-adapter",
          "kvDataAdapter",
          local,
        );
    cacheAdditions.push({ name: "data", expression: `${binding}()` });
  }
  if (configureCaches && cacheOptions.cdnCache === "workers-cache") {
    const existingCdnSlot = getVinextCacheSlot(existingVinextCall, "cdn");
    const existingCallee =
      existingCdnSlot?.value.type === "CallExpression" &&
      existingCdnSlot.value.callee.type === "Identifier"
        ? existingCdnSlot.value.callee.name
        : undefined;
    const adapterImports = [
      ["@vinext/cloudflare/cache/workers-cache-cdn-adapter", "workersCacheCdnAdapter"],
      ["@vinext/cloudflare/cache/cdn-adapter", "cdnAdapter"],
    ].map(([source, imported]) => ({
      source,
      imported,
      local: commonJs
        ? findRequiredBinding(program, source, imported)
        : findImportedBinding(program, source, imported),
    }));
    const {
      source,
      imported,
      local: existing,
    } = adapterImports.find(({ local }) => local && local === existingCallee) ?? adapterImports[0];
    const existingUsesCloudflareAdapter = Boolean(existing && existingCallee === existing);
    // An existing custom CDN adapter is user-owned; init must not replace it.
    if (!existingCdnSlot || existingUsesCloudflareAdapter) {
      const local = existing ?? allocateBinding(bindings, imported);
      const binding = commonJs
        ? ensureNamedRequire(program, output, source, imported, local)
        : ensureNamedImport(program, output, source, imported, local);
      const adapterOptions =
        options.versionMetadataBinding &&
        options.versionMetadataBinding !== DEFAULT_VERSION_METADATA_BINDING
          ? `{ versionMetadataBinding: ${JSON.stringify(options.versionMetadataBinding)} }`
          : "";
      const expression = `${binding}(${adapterOptions})`;
      if (existingCdnSlot) {
        output.overwrite(
          (existingCdnSlot.value as AstNode).start,
          (existingCdnSlot.value as AstNode).end,
          expression,
        );
      } else {
        cacheAdditions.push({ name: "cdn", expression });
      }
    }
  }
  if (configureCaches && cacheOptions.cdnCache === "static-assets") {
    const imported = "staticAssetsAdapter";
    const source = "@vinext/cloudflare/cache/static-assets-adapter";
    const existing = commonJs
      ? findRequiredBinding(program, source, imported)
      : findImportedBinding(program, source, imported);
    const existingCdnSlot = getVinextCacheSlot(existingVinextCall, "cdn");
    const existingUsesStaticAssets = Boolean(
      existing &&
      existingCdnSlot?.value.type === "CallExpression" &&
      existingCdnSlot.value.callee.type === "Identifier" &&
      existingCdnSlot.value.callee.name === existing,
    );
    if (existingCdnSlot && !existingUsesStaticAssets) {
      throw new Error(
        "The existing vinext() CDN cache adapter does not match the selected Static Assets cache. Remove it before rerunning vinext init.",
      );
    }
    if (!existingCdnSlot || existingUsesStaticAssets) {
      const local = existing ?? allocateBinding(bindings, imported);
      const binding = commonJs
        ? ensureNamedRequire(program, output, source, imported, local)
        : ensureNamedImport(program, output, source, imported, local);
      const adapterOptions =
        options.assetsBinding && options.assetsBinding !== "ASSETS"
          ? `{ binding: ${JSON.stringify(options.assetsBinding)} }`
          : "";
      const expression = `${binding}(${adapterOptions})`;
      if (existingCdnSlot) {
        output.overwrite(
          (existingCdnSlot.value as AstNode).start,
          (existingCdnSlot.value as AstNode).end,
          expression,
        );
      } else {
        cacheAdditions.push({ name: "cdn", expression });
      }
    }
  }
  let imageOptimizerExpression: string | undefined;
  if (cacheOptions.imageOptimization === "cloudflare-images") {
    const source = "@vinext/cloudflare/images/images-optimizer";
    const imported = "imagesOptimizer";
    const existing = commonJs
      ? findRequiredBinding(program, source, imported)
      : findImportedBinding(program, source, imported);
    if (
      !isUsableImageOptimizer(existingImageOptimizer) ||
      isImagesOptimizerCall(existingImageOptimizer, existing)
    ) {
      const local = existing ?? allocateBinding(bindings, imported);
      const imageBinding = commonJs
        ? ensureNamedRequire(program, output, source, imported, local)
        : ensureNamedImport(program, output, source, imported, local);
      const bindingOption =
        options.imagesBinding && options.imagesBinding !== "IMAGES"
          ? `{ binding: ${JSON.stringify(options.imagesBinding)} }`
          : "";
      imageOptimizerExpression = `${imageBinding}(${bindingOption})`;
    }
  }
  const existingCloudflareBinding = commonJs
    ? findRequiredBinding(program, "@cloudflare/vite-plugin", "cloudflare")
    : findImportedBinding(program, "@cloudflare/vite-plugin", "cloudflare");
  const cloudflareLocal = existingCloudflareBinding ?? allocateBinding(bindings, "cloudflare");
  const cloudflareBinding = commonJs
    ? ensureNamedRequire(program, output, "@cloudflare/vite-plugin", "cloudflare", cloudflareLocal)
    : ensureNamedImport(program, output, "@cloudflare/vite-plugin", "cloudflare", cloudflareLocal);
  // The legacy start and deploy scripts read the Worker's built wrangler.json.
  // Init names the ssr Worker environment on a cloudflare() call it adds, or
  // on an existing one that names none (as it does for the App Router), and
  // reports where that environment builds so the scripts can follow it. When
  // the config can't be read statically, it says the scripts need pointing.
  const legacyPages = !options.isAppRouter && cacheOptions.legacyWrangler === true;
  const existingCloudflareCall = findPluginCall(config, cloudflareBinding);
  const workerOutDir = legacyPages
    ? planLegacyPagesWorkerOutDir(config, cacheOptions.warmCdnCache === true)
    : undefined;
  const cloudflareCallEnvironment = existingCloudflareCall
    ? cloudflareCallWorkerEnvironment(existingCloudflareCall)
    : "unnamed";
  const pinPagesWorker =
    workerOutDir !== undefined &&
    workerOutDir.kind !== "unsupported" &&
    cloudflareCallEnvironment !== "other";
  if (legacyPages) {
    if (pinPagesWorker && options.workerOutput) {
      options.workerOutput.dir =
        workerOutDir.kind === "present" ? workerOutDir.dir : LEGACY_PAGES_WORKER_OUT_DIR;
    } else if (!pinPagesWorker) {
      options.warnings?.push(...LEGACY_PAGES_WORKER_OUT_DIR_WARNING);
    }
  }
  ensurePlugins(
    output,
    config,
    [
      {
        expression: existingVinextCall
          ? `${vinextBinding}()`
          : options.cache
            ? vinextExpression(
                cacheOptions,
                vinextBinding,
                imageOptimizerExpression?.slice(0, imageOptimizerExpression.indexOf("(")) ||
                  "imagesOptimizer",
                options.imagesBinding,
                options.versionMetadataBinding,
                responseStoreBinding,
                options.assetsBinding,
                options.assetsDirectory,
              )
            : `${vinextBinding}()`,
        binding: vinextBinding,
      },
      {
        expression: cloudflarePluginExpression(
          options.isAppRouter,
          cloudflareBinding,
          pinPagesWorker && !existingCloudflareCall,
        ),
        binding: cloudflareBinding,
      },
    ],
    code,
  );
  if (pinPagesWorker && existingCloudflareCall && cloudflareCallEnvironment === "unnamed") {
    pinCloudflareCallToSsr(output, existingCloudflareCall, code);
  }
  if (pinPagesWorker && workerOutDir.kind === "insert") {
    insertLegacyPagesWorkerOutDir(output, workerOutDir, code);
  }
  ensureCloudflareViteEnvironment(output, config, cloudflareBinding, options.isAppRouter, code);
  if (existingVinextCall) {
    if (
      existingVinextCall.arguments.length === 0 &&
      (responseStoreExpression ||
        cacheAdditions.length > 0 ||
        imageOptimizerExpression ||
        cacheOptions.cdnCache === "static-assets" ||
        cacheOptions.prerender)
    ) {
      const properties: string[] = [];
      if (responseStoreExpression) {
        properties.push(`cache: ${responseStoreExpression}`);
      } else if (cacheAdditions.length > 0) {
        properties.push(
          `cache: { ${cacheAdditions.map(({ name, expression }) => `${name}: ${expression}`).join(", ")} }`,
        );
      }
      if (imageOptimizerExpression) {
        properties.push(`images: { optimizer: ${imageOptimizerExpression} }`);
      }
      if (cacheOptions.cdnCache === "static-assets" || cacheOptions.prerender) {
        properties.push('prerender: { routes: "*" }');
      }
      if (cacheOptions.cdnCache === "static-assets") {
        if (
          options.assetsDirectory &&
          path.normalize(options.assetsDirectory) !== path.normalize("dist/client")
        ) {
          properties.push(`clientOutDir: ${JSON.stringify(options.assetsDirectory)}`);
        }
      }
      const plugins = findProperty(config, "plugins");
      const propertyIndent = plugins
        ? (code
            .slice(0, (plugins as AstNode).start)
            .split("\n")
            .at(-1)
            ?.match(/^\s*/)?.[0] ?? "")
        : "";
      const closingIndent = `${propertyIndent}  `;
      const propertyEntryIndent = `${closingIndent}  `;
      output.appendLeft(
        existingVinextCall.end - 1,
        `{\n${propertyEntryIndent}${properties.join(`,\n${propertyEntryIndent}`)},\n${closingIndent}}`,
      );
    } else {
      ensureVinextResponseStore(output, config, vinextBinding, responseStoreExpression, code);
      ensureVinextCache(output, config, vinextBinding, cacheAdditions, code);
      ensureVinextImageOptimizer(output, config, vinextBinding, imageOptimizerExpression, code);
      if (cacheOptions.cdnCache === "static-assets" || cacheOptions.prerender) {
        ensureVinextPrerenderOptions(
          output,
          config,
          vinextBinding,
          cacheOptions.cdnCache === "static-assets"
            ? (options.assetsDirectory ?? "dist/client")
            : undefined,
          code,
        );
      }
    }
  }

  return formatInlineConfig(filePath, output.toString(), code);
}

export function usesCommonJsViteConfig(filePath: string, code: string): boolean {
  if (/\.(?:cjs|cts)$/.test(filePath)) return true;
  const program = parseViteConfig(filePath, code);
  return program.body.some(
    (statement) =>
      statement.type === "ExpressionStatement" &&
      statement.expression.type === "AssignmentExpression" &&
      statement.expression.left.type === "MemberExpression" &&
      statement.expression.left.object.type === "Identifier" &&
      statement.expression.left.object.name === "module" &&
      statement.expression.left.property.type === "Identifier" &&
      statement.expression.left.property.name === "exports",
  );
}
