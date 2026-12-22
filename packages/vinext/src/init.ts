/**
 * vinext init — one-command project migration for Next.js apps.
 *
 * Automates the steps needed to run a Next.js app under vinext:
 *
 *   1. Run `vinext check` to show compatibility report
 *   2. Add "type": "module" to package.json
 *   3. Rename CJS config files to .cjs
 *   4. Add vinext scripts to package.json
 *   5. Generate vite.config.ts and platform files, plus a Tailwind PostCSS
 *      config when Tailwind is only set up as a Turbopack loader
 *   6. Update .gitignore to include /dist/ and .vinext/
 *   7. Install dependencies (vite, @vitejs/plugin-react, and App Router deps)
 *   8. Print summary
 *
 * Non-destructive: does NOT modify next.config, tsconfig, or source files.
 * The project should work with both Next.js and vinext simultaneously.
 */

import fs from "node:fs";
import path, { toSlash } from "pathslash";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  detectProject,
  ensureESModule,
  renameCJSConfigs,
  detectPackageManager,
  detectPackageManagerName,
  findViteConfigPath,
  hasViteConfig,
} from "./utils/project.js";
import {
  cssModulesConfigSource,
  compactResourceName,
  findConfigKeepingWorkerName,
  setupCloudflarePlatform,
  setupCloudflareStaticExportFiles,
  updateViteConfigForCssModules,
  updateViteConfigForStaticExport,
  usesCommonJsViteConfig,
  validateCloudflarePlatformSetup,
} from "./init-cloudflare.js";
import type { CloudflareInitOptions, InitPlatform } from "./init-platform.js";
import { getPluginReactUpgradeDeps } from "./utils/plugin-react-version.js";
import { findPackageVersion, getReactUpgradeDeps } from "./utils/react-version.js";
import { isUnknownRecord } from "./utils/record.js";

export { getReactUpgradeDeps } from "./utils/react-version.js";

const terminalStyle = {
  bold: (value: string) => (process.stdout.isTTY ? `\x1b[1m${value}\x1b[0m` : value),
  cyan: (value: string) => (process.stdout.isTTY ? `\x1b[36m${value}\x1b[0m` : value),
  green: (value: string) => (process.stdout.isTTY ? `\x1b[32m${value}\x1b[0m` : value),
  yellow: (value: string) => (process.stdout.isTTY ? `\x1b[33m${value}\x1b[0m` : value),
};

function formatList(items: string[], indent: string): string {
  return items.map((item) => `${indent}- ${item}`).join("\n");
}

function isApproveBuildsError(error: unknown): boolean {
  const details = [
    error instanceof Error ? error.message : String(error),
    typeof error === "object" && error && "output" in error ? String(error.output) : "",
    typeof error === "object" && error && "stdout" in error ? String(error.stdout) : "",
    typeof error === "object" && error && "stderr" in error ? String(error.stderr) : "",
  ].join("\n");
  return (
    /approve-builds|ERR_PNPM_.*BUILD/i.test(details) ||
    (/pnpm/i.test(details) && /(ignored build scripts|blocked build scripts)/i.test(details))
  );
}

function hasAutomaticallyIgnoredBuilds(output: string): boolean {
  const automaticallyIgnored = output.match(
    /Automatically ignored builds during installation:\s*\n([\s\S]*?)(?:\n\s*\n|$)/i,
  )?.[1];
  if (!automaticallyIgnored) return false;
  return automaticallyIgnored
    .split("\n")
    .map((line) => line.trim())
    .some(
      (line) => line.length > 0 && !/^none\.?$/i.test(line) && !/^cannot identify\b/i.test(line),
    );
}

// The install's output goes through a pipe, so the package manager can't see
// that it ends up in a terminal and would print no colors. When vinext's own
// stdout is a color terminal, pass its color depth on as FORCE_COLOR, which
// pnpm (through supports-color) honors. Node's getColorDepth() accounts for
// NO_COLOR and TERM=dumb, and a FORCE_COLOR the user set is left alone.
function packageManagerEnv(): NodeJS.ProcessEnv {
  if (!process.stdout.isTTY || process.env.FORCE_COLOR !== undefined) return process.env;
  const level = { 4: "1", 8: "2", 24: "3" }[process.stdout.getColorDepth()];
  return level ? { ...process.env, FORCE_COLOR: level } : process.env;
}

function inspectPnpmIgnoredBuilds(root: string): string {
  const result = spawnSync("pnpm", ["ignored-builds"], {
    cwd: root,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
}

// ─── Types ───────────────────────────────────────────────────────────────────

export type InitOptions = {
  /** Project root directory */
  root: string;
  /** Dev server port (default: 3001), or false to omit the port flag. */
  port?: number | false;
  /** Skip the compatibility check step */
  skipCheck?: boolean;
  /** @internal — skip CSS Modules migration in the Next.js deploy harness. */
  skipCssModules?: boolean;
  /** Force overwrite even if vite.config.ts exists */
  force?: boolean;
  /** Deployment target selected by the user */
  platform?: InitPlatform;
  /** Configure build-time pre-rendering for all discovered static routes */
  prerender?: boolean;
  /** Cloudflare cache and image choices. */
  cloudflare?: CloudflareInitOptions;
  /** Install missing dependencies with the detected package manager (default: true). */
  install?: boolean;
  /** Script naming style (default: namespaced, e.g. dev:vinext). */
  scriptNames?: "namespaced" | "standard";
  /** @internal — override exec for testing (avoids ESM spy issues) */
  _exec?: (
    cmd: string,
    opts: { cwd: string; stdio: string },
  ) => string | void | Promise<string | void>;
  /** @internal — override pnpm ignored-builds inspection for testing */
  _inspectPnpmIgnoredBuilds?: (root: string) => string;
  /** @internal — stable compatibility date for snapshot tests */
  _today?: string;
};

type InitResult = {
  /** Whether dependencies were installed */
  installedDeps: string[];
  /** Whether "type": "module" was added */
  addedTypeModule: boolean;
  /** CJS config files that were renamed ([old, new] pairs) */
  renamedConfigs: Array<[string, string]>;
  /** Scripts added to package.json or migrated from older generated values */
  addedScripts: string[];
  /** Whether vite.config.ts was generated */
  generatedViteConfig: boolean;
  /** Whether vite.config.ts generation was skipped (already exists) */
  skippedViteConfig: boolean;
  /** Whether .gitignore was updated to include vinext-generated output */
  updatedGitignore: boolean;
  /** Deployment target configured by init */
  platform: InitPlatform;
  /** Platform-specific deployment files generated by init */
  generatedPlatformFiles: string[];
};

// ─── Vite Config Generation (minimal, non-Cloudflare) ────────────────────────

export function generateViteConfig(
  _isAppRouter: boolean,
  prerender = false,
  hasCssModules = false,
): string {
  const vinextCall = prerender ? `vinext({ prerender: { routes: "*" } })` : "vinext()";
  return `import vinext from "vinext";
import { defineConfig } from "vite";${hasCssModules ? '\nimport { createHash } from "node:crypto";\nimport path from "node:path";\nimport { patchCssModules } from "vite-css-modules";' : ""}

export default defineConfig({
  plugins: [${hasCssModules ? 'patchCssModules({ exportMode: "default" }), ' : ""}${vinextCall}],${hasCssModules ? cssModulesConfigSource() : ""}
});
`;
}

const CSS_MODULE_GLOBS = [
  "**/*.module.{css,scss,sass}",
  "**/.*.module.{css,scss,sass}",
  "**/.*/**/*.module.{css,scss,sass}",
  "**/.*/**/.*.module.{css,scss,sass}",
];
const CSS_MODULE_IGNORES = new Set([
  "node_modules",
  ".git",
  ".next",
  ".vinext",
  ".wrangler",
  ".cloudflare",
]);
const CSS_MODULE_ROOT_IGNORES = new Set(["dist", "out", "build", "coverage"]);

export function scanCssModuleFiles(root: string): boolean {
  const canonicalRoot = path.resolve(root);
  return fs
    .globSync(CSS_MODULE_GLOBS, {
      cwd: root,
      withFileTypes: true,
      exclude: (entry) =>
        entry.isDirectory() &&
        (CSS_MODULE_IGNORES.has(entry.name) ||
          (toSlash(entry.parentPath) === canonicalRoot && CSS_MODULE_ROOT_IGNORES.has(entry.name))),
    })
    .some((entry) => /\.module\.(css|scss|sass)$/.test(entry.name));
}

// ─── Tailwind CSS via PostCSS ────────────────────────────────────────────────

const NEXT_CONFIG_FILES = [
  "next.config.ts",
  "next.config.mts",
  "next.config.mjs",
  "next.config.js",
  "next.config.cjs",
];
const TAILWIND_LOADERS = ["@tailwindcss/turbopack", "@tailwindcss/webpack"];

const TAILWIND_POSTCSS_CONFIG = `const config = {
  plugins: {
    "@tailwindcss/postcss": {},
  },
};

export default config;
`;

/**
 * Whether the project gets Tailwind from a Turbopack loader (as create-next-app
 * 16.4+ sets up in `turbopack.rules`) rather than from PostCSS, which is the
 * only way vinext compiles Tailwind. The config is not evaluated: a Next config
 * that names the loader, or a declared loader package, is enough.
 */
function usesTailwindTurbopackLoader(root: string): boolean {
  for (const file of NEXT_CONFIG_FILES) {
    const configPath = path.join(root, file);
    if (!fs.existsSync(configPath)) continue;
    const source = fs.readFileSync(configPath, "utf-8");
    if (TAILWIND_LOADERS.some((loader) => source.includes(loader))) return true;
  }
  return TAILWIND_LOADERS.some((loader) => isDepInstalled(root, loader));
}

// postcss-load-config's search order, as Vite uses it; package.json counts
// only when it has a `postcss` field.
const POSTCSS_CONFIG_SEARCH_ORDER = [
  ".postcssrc",
  ".postcssrc.json",
  ".postcssrc.yaml",
  ".postcssrc.yml",
  ".postcssrc.ts",
  ".postcssrc.cts",
  ".postcssrc.mts",
  ".postcssrc.js",
  ".postcssrc.cjs",
  ".postcssrc.mjs",
  "postcss.config.ts",
  "postcss.config.cts",
  "postcss.config.mts",
  "postcss.config.js",
  "postcss.config.cjs",
  "postcss.config.mjs",
];

/** The source of the PostCSS config Vite would load, which init never replaces. */
function readPostcssConfig(root: string): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8"));
    // Like the loader, skip falsy values.
    if (pkg.postcss) return JSON.stringify(pkg.postcss);
  } catch {
    // An unreadable package.json has no PostCSS config.
  }
  for (const file of POSTCSS_CONFIG_SEARCH_ORDER) {
    const configPath = path.join(root, file);
    if (!fs.existsSync(configPath)) continue;
    // Like the loader, skip blank config files.
    const source = fs.readFileSync(configPath, "utf-8");
    if (source.trim() !== "") return source;
  }
  return undefined;
}

/**
 * How init sets Tailwind up for vinext when Next.js gets it from a Turbopack
 * loader. Next.js runs PostCSS after that loader, on CSS Tailwind has already
 * compiled, so adding the PostCSS config leaves Next's output unchanged.
 *
 * - `generate`: write `postcss.config.mjs` and install `@tailwindcss/postcss`.
 * - `install`: the config already uses `@tailwindcss/postcss` (for example
 *   the one an earlier run generated before its install failed), so only the
 *   package may be missing.
 * - `manual`: the config in effect does not mention Tailwind. Init leaves it
 *   alone and asks the user to set Tailwind up.
 * - `none`: no Turbopack loader, or Tailwind is already handled.
 *
 * Pass `viteConfigPath` only when init keeps that Vite config.
 */
type TailwindPostcssSetup = "generate" | "install" | "manual" | "none";

function getTailwindPostcssSetup(root: string, viteConfigPath?: string): TailwindPostcssSetup {
  if (!usesTailwindTurbopackLoader(root)) return "none";
  const viteConfig = viteConfigPath ? fs.readFileSync(viteConfigPath, "utf-8") : "";
  // Vite ignores PostCSS config files when its config sets `css.postcss` or the
  // Lightning CSS transformer, and a Vite config that mentions Tailwind (e.g.
  // `@tailwindcss/vite`) handles it there.
  const config = /postcss|lightningcss|tailwindcss/.test(viteConfig)
    ? viteConfig
    : readPostcssConfig(root);
  if (config === undefined) return "generate";
  // Lightning CSS replaces PostCSS whatever the PostCSS options say.
  if (/lightningcss/.test(config) && !config.includes("@tailwindcss/vite")) return "manual";
  if (config.includes("@tailwindcss/postcss")) return "install";
  return config.includes("tailwindcss") ? "none" : "manual";
}

// ─── Script Addition ─────────────────────────────────────────────────────────

/**
 * Add Vite scripts to package.json without overwriting custom scripts.
 * Exact scripts generated by older vinext versions are migrated in place.
 * Returns the list of script names that were added or migrated.
 */
export function addScripts(
  root: string,
  port?: number | false,
  platform: InitPlatform = "node",
  options: {
    deployResponseStore?: boolean;
    warmCdnCache?: boolean;
    legacyWrangler?: boolean;
    scriptNames?: "namespaced" | "standard";
    workerName?: string;
    /** A static export deploys static assets only, from the root Wrangler config. */
    staticExport?: boolean;
  } = {},
): string[] {
  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) return [];

  try {
    const raw = fs.readFileSync(pkgPath, "utf-8");
    const pkg = JSON.parse(raw);

    if (!pkg.scripts) {
      pkg.scripts = {};
    }

    const added: string[] = [];
    const addScript = (
      name: string,
      command: string,
      legacyCommands: Array<string | RegExp> = [],
    ) => {
      const scriptName = options.scriptNames === "standard" ? name : `${name}:vinext`;
      const existing = pkg.scripts[scriptName];
      if (
        existing &&
        !legacyCommands.some((legacy) =>
          typeof legacy === "string" ? existing === legacy : legacy.test(existing),
        )
      ) {
        return;
      }
      if (existing === command) return;
      pkg.scripts[scriptName] = command;
      added.push(scriptName);
    };

    const devScriptName = options.scriptNames === "standard" ? "dev" : "dev:vinext";
    const legacyDevScript = pkg.scripts[devScriptName];
    const devCommand =
      port === undefined &&
      typeof legacyDevScript === "string" &&
      /^vinext dev(?: --port \d+)?$/.test(legacyDevScript)
        ? legacyDevScript.replace(/^vinext /, "vite ")
        : port === false
          ? "vite dev"
          : `vite dev --port ${port ?? 3001}`;
    addScript("dev", devCommand, ["vinext dev", /^vinext dev --port \d+$/]);
    addScript("build", "vite build", ["vinext build"]);
    addScript(
      "start",
      platform === "cloudflare"
        ? !options.legacyWrangler
          ? "vite preview"
          : options.staticExport
            ? "wrangler dev"
            : "wrangler dev --config dist/server/wrangler.json"
        : "vinext start",
      // Earlier inits served a static export's Worker build, and a static
      // export's assets once an app is no longer an export.
      options.staticExport ? ["wrangler dev --config dist/server/wrangler.json"] : ["wrangler dev"],
    );

    if (platform === "cloudflare") {
      addScript(
        "deploy",
        options.staticExport
          ? "vinext-cloudflare deploy"
          : !options.legacyWrangler
            ? options.warmCdnCache
              ? "vinext-cloudflare deploy --warm-cache"
              : "vinext-cloudflare deploy"
            : options.warmCdnCache
              ? "vinext-cloudflare deploy --config dist/server/wrangler.json --warm-cache"
              : "vinext-cloudflare deploy --config dist/server/wrangler.json",
        // Earlier inits deployed a static export's Worker build, or, for an
        // app that is no longer an export, its assets.
        options.staticExport
          ? [
              "vinext-cloudflare deploy --warm-cache",
              "vinext-cloudflare deploy --config dist/server/wrangler.json",
              "vinext-cloudflare deploy --config dist/server/wrangler.json --warm-cache",
            ]
          : options.legacyWrangler
            ? ["vinext-cloudflare deploy"]
            : [],
      );
      if (options.deployResponseStore && !pkg.scripts["deploy:response-store"]) {
        pkg.scripts["deploy:response-store"] = !options.legacyWrangler
          ? `cf deploy --prebuilt --mode production --worker ${compactResourceName(options.workerName ?? detectProject(root).projectName, "-response-store", 63)}`
          : "wrangler deploy --config wrangler.response-store.jsonc";
        added.push("deploy:response-store");
      }
    }

    if (added.length > 0) {
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf-8");
    }

    return added;
  } catch {
    return [];
  }
}

// ─── Dependency Installation ─────────────────────────────────────────────────

export type InitDependencyGroups = {
  dependencies: string[];
  devDependencies: string[];
};

export function getInitDependencyGroups(
  isAppRouter: boolean,
  platform: InitPlatform,
  cloudflare?: CloudflareInitOptions,
  hasCssModules = false,
  tailwindPostcss = false,
  staticExport = false,
): InitDependencyGroups {
  const dependencies = ["vinext"];
  const devDependencies = ["vite@^8", "@vitejs/plugin-react"];
  if (isAppRouter) {
    dependencies.push("react-server-dom-webpack");
    devDependencies.push("@vitejs/plugin-rsc");
  }
  if (platform === "cloudflare" && staticExport) {
    // A static export builds with vinext alone and deploys static assets only.
    dependencies.push("@vinext/cloudflare");
    devDependencies.push(cloudflare?.legacyWrangler ? "wrangler" : "cf@latest");
  } else if (platform === "cloudflare") {
    dependencies.push("@vinext/cloudflare");
    if (
      cloudflare?.cdnCache === "response-store" &&
      (cloudflare.responseStoreMode ?? "service-binding") === "service-binding"
    ) {
      dependencies.push("@cloudflare/workers-response-store");
    }
    if (!cloudflare?.legacyWrangler) {
      devDependencies.push("@cloudflare/vite-plugin@^2", "cf@latest");
    } else {
      devDependencies.push("@cloudflare/vite-plugin@1", "wrangler");
    }
  }
  if (hasCssModules) devDependencies.push("vite-css-modules", "postcss");
  if (tailwindPostcss) devDependencies.push("@tailwindcss/postcss");
  return { dependencies, devDependencies };
}

export function getInitDeps(
  isAppRouter: boolean,
  platform: InitPlatform,
  cloudflare?: CloudflareInitOptions,
  hasCssModules = false,
): string[] {
  const groups = getInitDependencyGroups(isAppRouter, platform, cloudflare, hasCssModules);
  return [...groups.dependencies, ...groups.devDependencies];
}

export function isDepInstalled(root: string, dep: string): boolean {
  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    const allDeps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
    };
    const { name, version, hasExplicitVersion } = parseDependencySpecifier(dep);
    if (!(name in allDeps)) return false;
    if (!hasExplicitVersion || allDeps[name] === version) return true;
    return satisfiesCaretMajor(allDeps[name], version);
  } catch {
    return false;
  }
}

const CARET_MAJOR_RE = /^\^(\d+)$/;
// `catalog:`, `workspace:`, `npm:` aliases, `file:`, `git+https:` and so on.
const PROTOCOL_SPEC_RE = /^[a-z][a-z0-9+.-]*:/i;
// One stable version or range that stays within a single major: `^8.4.0`,
// `~8.3.2`, `8.3.0`, `8.x`. No `>=`, prereleases or comparator sets.
const STABLE_MAJOR_RANGE_RE = /^(?:\^|~|=)?v?(\d+)(?:\.(?:\d+|x|\*)){0,2}$/;

/**
 * Whether a declared spec meets a caret-major request like `vite@^8`, so a
 * project on `^8.4.0` keeps its spec while one on `^7.0.0` is upgraded.
 * Protocol and alias specs are the project's own choice and count as met.
 * Any other spec this can't confirm stays within the major (`>=8.1`, `<8`,
 * `>=7 <8`, `||` ranges, prereleases such as `2.0.0-rc.9`, dist-tags) is
 * upgraded.
 */
function satisfiesCaretMajor(declared: unknown, requested: string): boolean {
  const required = CARET_MAJOR_RE.exec(requested);
  if (!required || typeof declared !== "string") return false;
  const spec = declared.trim();
  if (PROTOCOL_SPEC_RE.test(spec)) return true;
  const match = STABLE_MAJOR_RANGE_RE.exec(spec);
  return match !== null && Number(match[1]) === Number(required[1]);
}

function parseDependencySpecifier(specifier: string): {
  name: string;
  version: string;
  hasExplicitVersion: boolean;
} {
  if (specifier.startsWith("@")) {
    const versionSeparator = specifier.indexOf("@", 1);
    if (versionSeparator !== -1) {
      return {
        name: specifier.slice(0, versionSeparator),
        version: specifier.slice(versionSeparator + 1),
        hasExplicitVersion: true,
      };
    }
    return { name: specifier, version: "latest", hasExplicitVersion: false };
  }

  const versionSeparator = specifier.indexOf("@");
  if (versionSeparator !== -1) {
    return {
      name: specifier.slice(0, versionSeparator),
      version: specifier.slice(versionSeparator + 1),
      hasExplicitVersion: true,
    };
  }
  return { name: specifier, version: "latest", hasExplicitVersion: false };
}

function dependencyMap(
  pkg: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const dependencies = pkg[key];
  return isUnknownRecord(dependencies) ? dependencies : undefined;
}

function addDependencyEntries(root: string, deps: string[], { dev }: { dev: boolean }): string[] {
  if (deps.length === 0) return [];

  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) return [];

  const pkg: unknown = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
  if (!isUnknownRecord(pkg)) {
    throw new Error("Cannot add dependencies: package.json must contain a JSON object.");
  }
  const targetKey = dev ? "devDependencies" : "dependencies";
  // Fail visibly rather than overwrite a malformed field or skip required entries.
  if (pkg[targetKey] != null && !isUnknownRecord(pkg[targetKey])) {
    throw new Error(`Cannot add dependencies: "${targetKey}" in package.json must be an object.`);
  }
  const target = dependencyMap(pkg, targetKey) ?? {};
  pkg[targetKey] = target;
  const dependencies = dependencyMap(pkg, "dependencies");
  const devDependencies = dependencyMap(pkg, "devDependencies");
  const added: string[] = [];

  for (const dep of deps) {
    const { name, version, hasExplicitVersion } = parseDependencySpecifier(dep);
    const existingTarget =
      dependencies?.[name] !== undefined
        ? dependencies
        : devDependencies?.[name] !== undefined
          ? devDependencies
          : undefined;

    if (existingTarget) {
      if (!hasExplicitVersion || existingTarget[name] === version) continue;
      existingTarget[name] = version;
      added.push(name);
      continue;
    }

    target[name] = version;
    added.push(name);
  }

  if (added.length > 0) {
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf-8");
  }

  return added;
}

/** The spec in the manifest sections `isDepInstalled` reads. */
function readDeclaredDependency(root: string, name: string): string | undefined {
  try {
    const pkg: unknown = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8"));
    if (!isUnknownRecord(pkg)) return undefined;
    const declared =
      dependencyMap(pkg, "dependencies")?.[name] ??
      dependencyMap(pkg, "devDependencies")?.[name] ??
      dependencyMap(pkg, "peerDependencies")?.[name];
    return typeof declared === "string" ? declared : undefined;
  } catch {
    return undefined;
  }
}

/** The declared spec, or the installed version of a package hoisted from elsewhere. */
function readCurrentDependencyVersion(root: string, name: string): string | undefined {
  const declared = readDeclaredDependency(root, name);
  if (declared !== undefined) return declared;
  try {
    const resolved = createRequire(path.join(root, "package.json")).resolve(name);
    return findPackageVersion(resolved, name) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Check if react/react-dom need upgrading for react-server-dom-webpack compatibility.
 *
 * react-server-dom-webpack versions are pinned to match their React version
 * (e.g. rsdw@19.3.1 requires react@^19.3.1). When a project has an older
 * React (e.g. create-next-app ships react@19.2.3), we need to upgrade
 * react/react-dom BEFORE installing rsdw to avoid peer-dep conflicts.
 *
 * Uses createRequire to resolve react's package.json through Node's module
 * resolution, which works correctly across all package managers (npm, pnpm,
 * yarn, Yarn PnP) and monorepo layouts with hoisting/symlinking.
 *
 * Returns ["react@latest", "react-dom@latest"] if upgrade is needed, [] otherwise.
 */
async function installDeps(
  root: string,
  deps: string[],
  exec: (
    cmd: string,
    opts: { cwd: string; stdio: string },
  ) => string | void | Promise<string | void>,
  { dev = true }: { dev?: boolean } = {},
): Promise<string> {
  if (deps.length === 0) return "";

  const baseCmd = detectPackageManager(root);
  // Strip " -D" for non-dev installs (keeps deps in "dependencies", not "devDependencies")
  const installCmd = dev ? baseCmd : baseCmd.replace(/ -D$/, "");
  const depsStr = deps.map((dep) => JSON.stringify(dep)).join(" ");

  return (
    (await exec(`${installCmd} ${depsStr}`, {
      cwd: root,
      stdio: "inherit",
    })) ?? ""
  );
}

// ─── .gitignore Update ───────────────────────────────────────────────────────

/**
 * Ensure vinext-generated output directories are listed in .gitignore.
 * Creates the file if it doesn't exist. Returns true if the file was modified
 * (or created), false if all entries were already present.
 */
export function updateGitignore(
  root: string,
  platform: InitPlatform = "node",
  legacyWrangler = false,
): boolean {
  const gitignorePath = path.join(root, ".gitignore");
  const entries = [
    {
      entry: "/dist/",
      coveredBy: new Set(["/dist/", "/dist", "dist/", "dist"]),
    },
    {
      entry: ".vinext/",
      coveredBy: new Set(["/.vinext/", "/.vinext", ".vinext/", ".vinext"]),
    },
    ...(platform === "cloudflare" && legacyWrangler
      ? [
          {
            entry: ".wrangler/",
            coveredBy: new Set(["/.wrangler/", "/.wrangler", ".wrangler/", ".wrangler"]),
          },
        ]
      : []),
    ...(platform === "cloudflare" && !legacyWrangler
      ? [
          {
            entry: ".cloudflare/",
            coveredBy: new Set(["/.cloudflare/", "/.cloudflare", ".cloudflare/", ".cloudflare"]),
          },
        ]
      : []),
  ];

  let content = "";
  let lines: string[] = [];
  if (fs.existsSync(gitignorePath)) {
    content = fs.readFileSync(gitignorePath, "utf-8");
    lines = content.split("\n").map((l) => l.trim());
  }

  const missingEntries = entries
    .filter(({ coveredBy }) => !lines.some((line) => coveredBy.has(line)))
    .map(({ entry }) => entry);

  if (missingEntries.length === 0) {
    return false;
  }

  // Append entries with a trailing newline, ensuring we don't merge with an existing last line
  const separator = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
  fs.writeFileSync(gitignorePath, content + separator + missingEntries.join("\n") + "\n", "utf-8");
  return true;
}

/**
 * Read `output` from the Next.js config as `vinext build` does: an inline
 * `vinext({ nextConfig })` in the Vite config wins over next.config, and both
 * are evaluated with NODE_ENV set to production and `.env.production` loaded as
 * the build loads it. The Vite config is read as written, without running
 * plugin `config` hooks, so a plugin that changes `root`, `envDir` or `mode` is
 * not seen. A config that cannot load here keeps the Worker-first default.
 * The loader is imported lazily because it needs Vite, which create-vinext-app
 * runs without.
 *
 * For an export, also returns the client output directory the export is
 * written to, relative to `root`, read from the same Vite config the way
 * `vinext-cloudflare deploy` reads it: vinext's `clientOutDir`, otherwise the
 * client environment's `build.outDir`, otherwise `<build.outDir>/client`,
 * each relative to the config's root, otherwise `dist/client`.
 * Returns null for an app that isn't an export.
 */
async function resolveStaticExport(
  root: string,
  viteConfigPath: string | undefined,
): Promise<{ clientOutDir: string; viteConfigHasCloudflarePlugin: boolean } | null> {
  let configModule: typeof import("./config/next-config.js");
  let dotenvModule: typeof import("./config/dotenv.js");
  let prerenderConfigModule: typeof import("./config/prerender.js");
  try {
    [configModule, dotenvModule, prerenderConfigModule] = await Promise.all([
      import("./config/next-config.js"),
      import("./config/dotenv.js"),
      import("./config/prerender.js"),
    ]);
  } catch {
    return null;
  }
  const {
    findVinextNextConfigInPlugins,
    loadNextConfig,
    PHASE_PRODUCTION_BUILD,
    resolveNextConfigInput,
  } = configModule;
  // Restore the environment afterwards so the build-time values do not leak
  // into the rest of init, such as the dependency install.
  const savedEnv = { ...process.env };
  // Next.js's vendored global declarations mark NODE_ENV readonly.
  Reflect.set(process.env, "NODE_ENV", "production");
  try {
    // As in a Vite CLI build, the root production dotenv loads before the Vite
    // config evaluates, then the plugin loads the Vite envDir for the config's
    // mode before either config source resolves.
    dotenvModule.loadDotenv({ root, mode: "production" });
    let mode = "production";
    let inline: Awaited<ReturnType<typeof findVinextNextConfigInPlugins>> = null;
    // Like the plugin, the Vite config's root decides where next.config and
    // the default envDir live, while an explicit envDir resolves from the CLI root.
    let configRoot = root;
    let envDir: string | false | undefined;
    let clientOutDir = path.join(root, "dist", "client");
    let viteConfigHasCloudflarePlugin = false;
    if (viteConfigPath) {
      try {
        const { loadConfigFromFile } = await import("vite");
        const loaded = await loadConfigFromFile(
          { command: "build", mode: "production", isSsrBuild: false, isPreview: false },
          viteConfigPath,
          root,
          "silent",
        );
        if (typeof loaded?.config.mode === "string") mode = loaded.config.mode;
        if (typeof loaded?.config.root === "string") {
          configRoot = path.resolve(root, loaded.config.root);
        }
        const configuredEnvDir = loaded?.config.envDir;
        if (configuredEnvDir === false) envDir = false;
        else if (typeof configuredEnvDir === "string")
          envDir = path.resolve(root, configuredEnvDir);
        inline = await findVinextNextConfigInPlugins(loaded?.config.plugins);
        // As `vinext-cloudflare deploy --skip-build` resolves the directory it
        // uploads (loadDeployViteConfigMetadata).
        // As deploy decides whether an export still builds a Worker, however
        // the config composes cloudflare().
        viteConfigHasCloudflarePlugin = await prerenderConfigModule.hasCloudflarePluginInPlugins(
          loaded?.config.plugins,
        );
        clientOutDir = prerenderConfigModule.resolveViteConfigClientOutDir(
          root,
          loaded?.config,
          await prerenderConfigModule.findVinextRouteRootConfigInPlugins(loaded?.config.plugins),
        );
      } catch {
        // A Vite config whose plugins are not installed yet cannot load here;
        // next.config still decides.
      }
    }
    if (envDir !== false) dotenvModule.loadDotenv({ root: envDir ?? configRoot, mode });
    // After loading that dotenv, the plugin's config hook sets NODE_ENV again
    // before loading next.config, whatever the Vite config assigned.
    Reflect.set(process.env, "NODE_ENV", "production");
    const nextConfig = inline
      ? await resolveNextConfigInput(inline, PHASE_PRODUCTION_BUILD)
      : await loadNextConfig(configRoot, PHASE_PRODUCTION_BUILD, { silent: true });
    if (nextConfig?.output !== "export") return null;
    return {
      clientOutDir: toSlash(path.relative(root, clientOutDir)) || ".",
      viteConfigHasCloudflarePlugin,
    };
  } catch {
    return null;
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(savedEnv, key)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  }
}

type PlatformSetupContext = {
  root: string;
  isAppRouter: boolean;
  existingViteConfigPath?: string;
  packageManager?: string;
  viteConfigExists: boolean;
  force: boolean;
  prerender?: boolean;
  hasCssModules: boolean;
  isStaticExport?: boolean;
  /** A static export's client output directory, relative to `root`. */
  staticExportAssetsDirectory?: string;
  /** Whether a static export's loaded Vite config includes cloudflare(). */
  staticExportViteConfigHasCloudflarePlugin?: boolean;
  today?: string;
};

type PlatformSetupResult = {
  generatedViteConfig: boolean;
  skippedViteConfig: boolean;
  generatedPlatformFiles: string[];
  nextSteps: string[];
  preservedExistingGenerateScopedName: boolean;
};

function setupNodePlatform(context: PlatformSetupContext): PlatformSetupResult {
  if (context.viteConfigExists && !context.force) {
    if (context.hasCssModules && context.existingViteConfigPath) {
      const current = fs.readFileSync(context.existingViteConfigPath, "utf-8");
      const update = updateViteConfigForCssModules(context.existingViteConfigPath, current);
      if (update.code !== current) fs.writeFileSync(context.existingViteConfigPath, update.code);
      return {
        generatedViteConfig: update.code !== current,
        skippedViteConfig: update.code === current,
        generatedPlatformFiles: [],
        nextSteps: [],
        preservedExistingGenerateScopedName: update.preservedExistingGenerateScopedName,
      };
    }
    return {
      generatedViteConfig: false,
      skippedViteConfig: true,
      generatedPlatformFiles: [],
      nextSteps: [],
      preservedExistingGenerateScopedName: false,
    };
  }

  fs.writeFileSync(
    context.existingViteConfigPath ?? path.join(context.root, "vite.config.ts"),
    generateViteConfig(context.isAppRouter, context.prerender, context.hasCssModules),
    "utf-8",
  );
  return {
    generatedViteConfig: true,
    skippedViteConfig: false,
    generatedPlatformFiles: [],
    nextSteps: [],
    preservedExistingGenerateScopedName: false,
  };
}

/**
 * A static export deploys to Cloudflare as static assets only, as Next.js
 * gives an export no server, so its Vite config needs only the vinext plugin.
 */
function setupCloudflareStaticExport(
  context: PlatformSetupContext,
  cloudflare: CloudflareInitOptions,
): PlatformSetupResult {
  let generatedViteConfig = false;
  let preservedExistingGenerateScopedName = false;
  if (context.existingViteConfigPath) {
    const current = fs.readFileSync(context.existingViteConfigPath, "utf-8");
    let updated = updateViteConfigForStaticExport(context.existingViteConfigPath, current);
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
    fs.writeFileSync(
      path.join(context.root, "vite.config.ts"),
      generateViteConfig(context.isAppRouter, false, context.hasCssModules),
      "utf-8",
    );
    generatedViteConfig = true;
  }
  return {
    generatedViteConfig,
    skippedViteConfig: !generatedViteConfig,
    ...setupCloudflareStaticExportFiles(context, cloudflare),
    preservedExistingGenerateScopedName,
  };
}

// ─── Main Entry ──────────────────────────────────────────────────────────────

export async function init(options: InitOptions): Promise<InitResult> {
  const root = path.resolve(options.root);
  if (!options.platform) {
    throw new Error("A deployment platform must be selected before running vinext init.");
  }
  const platform = options.platform;
  if (platform === "cloudflare" && !options.cloudflare) {
    throw new Error("Cloudflare init options must be resolved before running vinext init.");
  }
  const cloudflareOptions =
    platform === "cloudflare" && options.prerender
      ? { ...options.cloudflare!, prerender: true }
      : options.cloudflare;
  const exec =
    options._exec ??
    ((cmd: string, opts: { cwd: string; stdio: string }) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(cmd, {
          cwd: opts.cwd,
          // `exec` takes the install command as one string (the detected
          // package manager plus JSON-quoted dependency specs), and on Windows
          // package managers are `.cmd` shims, which Node only spawns through
          // a shell.
          // oxlint-disable-next-line vinext/no-shell-true
          shell: true,
          // Output is piped so a pnpm build-approval failure can be read from
          // it, and forwarded to the terminal as it arrives.
          stdio: ["inherit", "pipe", "pipe"],
          env: packageManagerEnv(),
        });
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => {
          const text = chunk.toString();
          output += text;
          process.stdout.write(text);
        });
        child.stderr.on("data", (chunk: Buffer) => {
          const text = chunk.toString();
          output += text;
          process.stderr.write(text);
        });
        child.on("error", (error) => reject(Object.assign(error, { output })));
        child.on("close", (status) => {
          if (status === 0) resolve(output);
          else {
            reject(
              Object.assign(new Error(`Command failed with exit code ${status}: ${cmd}`), {
                status,
                output,
              }),
            );
          }
        });
      }));

  // ── Pre-flight checks ──────────────────────────────────────────────────

  // Ensure package.json exists
  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) {
    console.error("  Error: No package.json found in the current directory.");
    console.error("  Run this command from the root of a Next.js project.\n");
    process.exit(1);
  }

  // Check if vite.config already exists — skip generation later, but continue
  let existingViteConfigPath = findViteConfigPath(root);
  if (existingViteConfigPath?.endsWith("vite.config.js")) {
    const existingConfig = fs.readFileSync(existingViteConfigPath, "utf-8");
    const cjsPath = existingViteConfigPath.replace(/\.js$/, ".cjs");
    if (usesCommonJsViteConfig(existingViteConfigPath, existingConfig) && fs.existsSync(cjsPath)) {
      throw new Error(
        "Cannot rename CommonJS vite.config.js because vite.config.cjs already exists. Remove or consolidate one of the files, then rerun vinext init.",
      );
    }
  }
  const viteConfigExists = hasViteConfig(root);

  const isApp = detectProject(root).isAppRouter;
  const hasCssModules = !options.skipCssModules && scanCssModuleFiles(root);
  // Node init with --force replaces the existing Vite config.
  const tailwindPostcssSetup = getTailwindPostcssSetup(
    root,
    platform === "node" && options.force ? undefined : existingViteConfigPath,
  );
  const pmName = detectPackageManagerName(root);
  const shouldInstall = options.install ?? true;

  const staticExport =
    platform === "cloudflare" ? await resolveStaticExport(root, existingViteConfigPath) : null;
  const isStaticExport = staticExport !== null;

  if (platform === "cloudflare") {
    validateCloudflarePlatformSetup(
      {
        root,
        isAppRouter: isApp,
        existingViteConfigPath,
        hasCssModules,
        isStaticExport,
        today: options._today,
      },
      cloudflareOptions!,
    );
  } else if (hasCssModules && existingViteConfigPath && !options.force) {
    updateViteConfigForCssModules(
      existingViteConfigPath,
      fs.readFileSync(existingViteConfigPath, "utf-8"),
    );
  }

  // Checked before setup, which generates cloudflare.config.ts when it is missing.
  const configKeepingWorkerName =
    platform === "cloudflare" ? findConfigKeepingWorkerName(root, cloudflareOptions!) : undefined;

  // ── Step 1: Compatibility check ────────────────────────────────────────

  if (!options.skipCheck) {
    console.log("  Running compatibility check...\n");
    const { runCheck, formatReport } = await import("./check.js");
    const checkResult = runCheck(root);
    console.log(formatReport(checkResult, { calledFromInit: true }));
    console.log(); // blank line before migration steps
  }

  // ── Step 2: Add "type": "module" ───────────────────────────────────────

  // Rename CJS configs first (before adding "type": "module") to avoid breakage.
  // vite.config.js is intentionally handled here rather than in the generic list
  // because its module syntax is detected with the same AST parser used for edits.
  const renamedConfigs = renameCJSConfigs(root);
  if (
    existingViteConfigPath?.endsWith("vite.config.js") &&
    usesCommonJsViteConfig(existingViteConfigPath, fs.readFileSync(existingViteConfigPath, "utf-8"))
  ) {
    const renamedPath = existingViteConfigPath.replace(/\.js$/, ".cjs");
    fs.renameSync(existingViteConfigPath, renamedPath);
    renamedConfigs.push([path.basename(existingViteConfigPath), path.basename(renamedPath)]);
    existingViteConfigPath = renamedPath;
  }
  const addedTypeModule = ensureESModule(root);

  // ── Step 3: Add scripts ────────────────────────────────────────────────

  const deployResponseStore =
    platform === "cloudflare" &&
    !isStaticExport &&
    options.cloudflare?.cdnCache === "response-store" &&
    (options.cloudflare.responseStoreMode ?? "service-binding") === "service-binding";
  const addedScripts = addScripts(root, options.port, platform, {
    deployResponseStore,
    warmCdnCache: options.cloudflare?.warmCdnCache ?? false,
    legacyWrangler: options.cloudflare?.legacyWrangler,
    scriptNames: options.scriptNames,
    // An existing config keeps its own Worker names, so --name isn't applied here either.
    workerName: configKeepingWorkerName ? undefined : options.cloudflare?.name,
    staticExport: isStaticExport,
  });

  // ── Step 4: Generate vite.config.ts ────────────────────────────────────

  const setupContext: PlatformSetupContext = {
    root,
    isAppRouter: isApp,
    existingViteConfigPath,
    packageManager: pmName,
    viteConfigExists,
    force: options.force ?? false,
    prerender: options.prerender,
    hasCssModules,
    isStaticExport,
    staticExportAssetsDirectory: staticExport?.clientOutDir,
    staticExportViteConfigHasCloudflarePlugin: staticExport?.viteConfigHasCloudflarePlugin,
    today: options._today,
  };
  const platformSetup =
    platform === "cloudflare"
      ? isStaticExport
        ? setupCloudflareStaticExport(setupContext, cloudflareOptions!)
        : setupCloudflarePlatform(setupContext, cloudflareOptions!)
      : setupNodePlatform(setupContext);
  const { generatedViteConfig, skippedViteConfig, generatedPlatformFiles } = platformSetup;

  if (tailwindPostcssSetup === "generate") {
    fs.writeFileSync(path.join(root, "postcss.config.mjs"), TAILWIND_POSTCSS_CONFIG, "utf-8");
  }

  // ── Step 5: Update .gitignore ──────────────────────────────────────────

  const updatedGitignore = updateGitignore(root, platform, options.cloudflare?.legacyWrangler);

  // ── Step 6: Install dependencies last ──────────────────────────────────

  const neededDeps = getInitDependencyGroups(
    isApp,
    platform,
    options.cloudflare,
    hasCssModules,
    tailwindPostcssSetup === "generate" || tailwindPostcssSetup === "install",
    isStaticExport,
  );
  const missingDependencies = neededDeps.dependencies.filter((dep) => !isDepInstalled(root, dep));
  const missingDevDependencies = neededDeps.devDependencies.filter(
    (dep) => !isDepInstalled(root, dep),
  );
  let dependencyInstallNeedsApproval = false;
  const dependencyEntriesAdded: string[] = [];
  const devDependencyEntriesAdded: string[] = [];
  // Versions before the upgrades below, so the summary can show what changed.
  const upgradedFrom = new Map<string, string | undefined>();
  const recordUpgrades = (deps: string[]) => {
    for (const dep of deps) {
      const { name } = parseDependencySpecifier(dep);
      upgradedFrom.set(name, readCurrentDependencyVersion(root, name));
    }
  };

  // For App Router: react-server-dom-webpack requires react/react-dom versions
  // to match exactly (e.g. rsdw@19.3.1 needs react@^19.3.1). If the installed
  // React is too old (common with create-next-app), upgrade it first as a
  // regular dependency to avoid ERESOLVE peer-dep conflicts. An already
  // declared RSDW below the floor is upgraded here too. Installing also checks
  // declared pins, which a clean install would resolve below the floor.
  if (isApp) {
    const reactUpgrade = shouldInstall
      ? [
          ...new Set([
            ...getReactUpgradeDeps(root),
            ...getReactUpgradeDeps(root, { fromManifest: true, installing: true }),
          ]),
        ]
      : getReactUpgradeDeps(root, { fromManifest: true });
    if (reactUpgrade.length > 0) {
      recordUpgrades(reactUpgrade);
      console.log(`  ${terminalStyle.cyan(terminalStyle.bold("Upgrading dependencies:"))}`);
      console.log(
        formatList(
          reactUpgrade.map((dep) => dep.replace(/@latest$/, "")),
          "    ",
        ),
      );
      try {
        if (shouldInstall) {
          const installOutput = await installDeps(root, reactUpgrade, exec, { dev: false });
          if (isApproveBuildsError(installOutput)) dependencyInstallNeedsApproval = true;
        } else {
          const added = addDependencyEntries(root, reactUpgrade, { dev: false });
          dependencyEntriesAdded.push(...added);
        }
      } catch (error) {
        if (pmName !== "pnpm" || !isApproveBuildsError(error)) throw error;
        dependencyInstallNeedsApproval = true;
      }
    }
  }

  // A declared @vitejs/plugin-react below vinext's peer range must move before
  // vinext installs, or npm stops with ERESOLVE.
  const pluginReactUpgrade = getPluginReactUpgradeDeps(root);
  if (pluginReactUpgrade.length > 0) {
    recordUpgrades(pluginReactUpgrade);
    console.log(`  ${terminalStyle.cyan(terminalStyle.bold("Upgrading devDependencies:"))}`);
    console.log(
      formatList(
        pluginReactUpgrade.map((dep) => dep.replace(/@latest$/, "")),
        "    ",
      ),
    );
    try {
      if (shouldInstall) {
        const installOutput = await installDeps(root, pluginReactUpgrade, exec);
        if (isApproveBuildsError(installOutput)) dependencyInstallNeedsApproval = true;
      } else {
        const added = addDependencyEntries(root, pluginReactUpgrade, { dev: true });
        devDependencyEntriesAdded.push(...added);
      }
    } catch (error) {
      if (pmName !== "pnpm" || !isApproveBuildsError(error)) throw error;
      dependencyInstallNeedsApproval = true;
    }
  }

  if (missingDependencies.length > 0) {
    console.log(`  ${terminalStyle.cyan(terminalStyle.bold("Installing dependencies:"))}`);
    console.log(formatList(missingDependencies, "    "));
    try {
      if (shouldInstall) {
        const installOutput = await installDeps(root, missingDependencies, exec, { dev: false });
        dependencyEntriesAdded.push(...missingDependencies);
        if (isApproveBuildsError(installOutput)) dependencyInstallNeedsApproval = true;
      } else {
        const added = addDependencyEntries(root, missingDependencies, { dev: false });
        dependencyEntriesAdded.push(...added);
      }
    } catch (error) {
      if (pmName !== "pnpm" || !isApproveBuildsError(error)) throw error;
      dependencyInstallNeedsApproval = true;
    }
    console.log();
  }

  if (missingDevDependencies.length > 0) {
    console.log(`  ${terminalStyle.cyan(terminalStyle.bold("Installing devDependencies:"))}`);
    console.log(formatList(missingDevDependencies, "    "));
    try {
      if (shouldInstall) {
        const installOutput = await installDeps(root, missingDevDependencies, exec);
        devDependencyEntriesAdded.push(...missingDevDependencies);
        if (isApproveBuildsError(installOutput)) dependencyInstallNeedsApproval = true;
      } else {
        const added = addDependencyEntries(root, missingDevDependencies, { dev: true });
        devDependencyEntriesAdded.push(...added);
      }
    } catch (error) {
      if (pmName !== "pnpm" || !isApproveBuildsError(error)) throw error;
      dependencyInstallNeedsApproval = true;
    }
    console.log();
  }

  if (
    pmName === "pnpm" &&
    shouldInstall &&
    !dependencyInstallNeedsApproval &&
    !options._exec &&
    hasAutomaticallyIgnoredBuilds(inspectPnpmIgnoredBuilds(root))
  ) {
    dependencyInstallNeedsApproval = true;
  } else if (
    pmName === "pnpm" &&
    shouldInstall &&
    !dependencyInstallNeedsApproval &&
    options._inspectPnpmIgnoredBuilds &&
    hasAutomaticallyIgnoredBuilds(options._inspectPnpmIgnoredBuilds(root))
  ) {
    dependencyInstallNeedsApproval = true;
  }

  // ── Step 7: Print summary ──────────────────────────────────────────────

  console.log(`  ${terminalStyle.green(terminalStyle.bold("vinext init complete!"))}\n`);

  // Upgrades are listed with their versions below rather than as added entries.
  const addedDependencies = dependencyEntriesAdded.filter((name) => !upgradedFrom.has(name));
  const addedDevDependencies = devDependencyEntriesAdded.filter((name) => !upgradedFrom.has(name));
  if (addedDependencies.length > 0) {
    console.log(`    ${terminalStyle.green("\u2713")} Added dependencies to dependencies:`);
    console.log(formatList(addedDependencies, "      "));
  }
  if (addedDevDependencies.length > 0) {
    console.log(`    ${terminalStyle.green("\u2713")} Added dependencies to devDependencies:`);
    console.log(formatList(addedDevDependencies, "      "));
  }
  for (const [name, from] of upgradedFrom) {
    const to = readDeclaredDependency(root, name);
    if (to === undefined || to === from) continue;
    console.log(
      `    ${terminalStyle.green("\u2713")} Upgraded ${name} ${from ?? "(not installed)"} \u2192 ${to}`,
    );
  }
  if (dependencyInstallNeedsApproval) {
    console.log(
      `    ${terminalStyle.yellow("!")} Dependency installation is waiting for build-script approval`,
    );
  }
  if (addedTypeModule) {
    console.log(`    ${terminalStyle.green("\u2713")} Added "type": "module" to package.json`);
  }
  for (const [oldName, newName] of renamedConfigs) {
    console.log(`    ${terminalStyle.green("\u2713")} Renamed ${oldName} \u2192 ${newName}`);
  }
  for (const script of addedScripts) {
    console.log(`    ${terminalStyle.green("\u2713")} Configured ${script} script`);
  }
  if (generatedViteConfig) {
    console.log(`    ${terminalStyle.green("\u2713")} Generated vite.config.ts`);
  }
  for (const file of generatedPlatformFiles) {
    console.log(`    ${terminalStyle.green("\u2713")} Generated ${file}`);
  }
  if (skippedViteConfig) {
    console.log(
      `    ${terminalStyle.yellow("-")} Skipped vite.config.ts (already exists, use --force to overwrite)`,
    );
  }
  if (updatedGitignore) {
    console.log(
      `    ${terminalStyle.green("\u2713")} Added vinext output directories to .gitignore`,
    );
  }
  if (hasCssModules) {
    console.log(`    ${terminalStyle.green("\u2713")} Configured vite-css-modules for CSS Modules`);
  }
  if (tailwindPostcssSetup === "generate") {
    console.log(
      `    ${terminalStyle.green("\u2713")} Generated postcss.config.mjs for Tailwind CSS (vinext does not run turbopack.rules loaders)`,
    );
  } else if (tailwindPostcssSetup === "manual") {
    console.log(
      `    ${terminalStyle.yellow("!")} Tailwind CSS is set up as a Turbopack loader, which vinext does not run; set up "@tailwindcss/postcss" or "@tailwindcss/vite" for vinext`,
    );
  }
  if (configKeepingWorkerName) {
    console.log(
      `    ${terminalStyle.yellow("!")} Kept the Worker name in the existing ${configKeepingWorkerName}; --name was not applied, so update it there if it should be "${cloudflareOptions!.name}"`,
    );
  }
  if (platformSetup.preservedExistingGenerateScopedName) {
    console.log(
      `    ${terminalStyle.yellow("!")} Preserved existing css.modules.generateScopedName; verify it produces identical class names in SSR and client builds`,
    );
  }

  const nextSteps = [...platformSetup.nextSteps];
  if (dependencyInstallNeedsApproval) {
    nextSteps.push(
      "Dependency installation is incomplete because pnpm blocked dependency build scripts:",
      "1. Review and approve the required build scripts:",
      "   pnpm approve-builds",
      "2. Finish installing dependencies:",
      "   pnpm install",
    );
  }
  const scriptName = (name: string) =>
    options.scriptNames === "standard" ? name : `${name}:vinext`;
  const deployResponseStoreCommandStep = deployResponseStore
    ? `    ${pmName} run deploy:response-store  Deploy Workers Response Store before the application\n`
    : "";
  const deployCommandStep =
    platform === "cloudflare"
      ? `    ${pmName} run ${scriptName("deploy")} Deploy to Cloudflare Workers\n`
      : "";
  const startCommandDescription =
    platform === "cloudflare"
      ? isStaticExport
        ? "Preview the static export locally"
        : !options.cloudflare?.legacyWrangler
          ? "Preview the built Worker locally"
          : "Start the built Worker locally with Wrangler"
      : "Start vinext production server";

  console.log(`
  ${terminalStyle.cyan(terminalStyle.bold("Next steps:"))}
${nextSteps.map((step) => `    ${step}`).join("\n")}${nextSteps.length > 0 ? "\n" : ""}
    ${pmName} run ${scriptName("dev")}    Start the vinext dev server
    ${pmName} run ${scriptName("build")}  Build production output
    ${pmName} run ${scriptName("start")}  ${startCommandDescription}
${deployResponseStoreCommandStep}${deployCommandStep}${options.scriptNames === "standard" ? "" : `    ${pmName} run dev           Start Next.js (still works as before)\n`}
`);

  const installedDeps = [...new Set([...dependencyEntriesAdded, ...devDependencyEntriesAdded])];

  return {
    installedDeps,
    addedTypeModule,
    renamedConfigs,
    addedScripts,
    generatedViteConfig,
    skippedViteConfig,
    updatedGitignore,
    platform,
    generatedPlatformFiles,
  };
}
