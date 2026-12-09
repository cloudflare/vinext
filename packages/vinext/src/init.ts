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
 *   6. Update .gitignore to include /dist/ and .vinext/, and add them to the
 *      ignores of a create-next-app ESLint config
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
import { TURBOPACK_JSON_POSTCSS_CONFIG_FILE } from "./plugins/postcss.js";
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
  parseViteConfig,
  setupCloudflarePlatform,
  updateViteConfigForCssModules,
  usesCommonJsViteConfig,
  validateCloudflarePlatformSetup,
} from "./init-cloudflare.js";
import type { CloudflareInitOptions, InitPlatform } from "./init-platform.js";
import type { ESTree } from "vite";
import { getPluginReactUpgradeDeps } from "./utils/plugin-react-version.js";
import { getTypesNodeUpgrade } from "./utils/types-node-version.js";
import { findPackageVersion, getReactUpgradeDeps } from "./utils/react-version.js";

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

// SGR color sequences. Built from a string so the source has no control
// character in a regex literal.
const ANSI_COLOR_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function stripAnsiColors(value: string): string {
  return value.replace(ANSI_COLOR_RE, "");
}

/**
 * The environment for the package-manager install. Its stdout and stderr are
 * piped so init can scan them for blocked build scripts, which makes pnpm (and
 * other chalk/supports-color CLIs) see a non-TTY and drop colors (#2863).
 * When init itself writes to a terminal, ask for colors explicitly; the output
 * is echoed to that terminal unchanged, and the scanners strip the codes.
 * NO_COLOR and an explicit FORCE_COLOR keep their meaning.
 */
export function getInstallCommandEnv(
  env: NodeJS.ProcessEnv = process.env,
  stdoutIsTTY: boolean = Boolean(process.stdout.isTTY),
): NodeJS.ProcessEnv {
  if (!stdoutIsTTY || env.FORCE_COLOR !== undefined || env.NO_COLOR !== undefined) return env;
  return { ...env, FORCE_COLOR: "1" };
}

function isApproveBuildsError(error: unknown): boolean {
  const details = stripAnsiColors(
    [
      error instanceof Error ? error.message : String(error),
      typeof error === "object" && error && "output" in error ? String(error.output) : "",
      typeof error === "object" && error && "stdout" in error ? String(error.stdout) : "",
      typeof error === "object" && error && "stderr" in error ? String(error.stderr) : "",
    ].join("\n"),
  );
  return (
    /approve-builds|ERR_PNPM_.*BUILD/i.test(details) ||
    (/pnpm/i.test(details) && /(ignored build scripts|blocked build scripts)/i.test(details))
  );
}

function hasAutomaticallyIgnoredBuilds(output: string): boolean {
  const automaticallyIgnored = stripAnsiColors(output).match(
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
  /**
   * pnpm blocked dependency build scripts, so installation stopped until the
   * user runs `pnpm approve-builds` and `pnpm install`.
   */
  dependencyInstallNeedsApproval: boolean;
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
 * 16.4+ sets up in `turbopack.rules`) rather than from PostCSS. vinext runs
 * `turbopack.rules` loaders too (src/plugins/webpack-loaders.ts). init still
 * sets up `@tailwindcss/postcss`: like Next.js, Vite runs PostCSS after the
 * loader, on CSS Tailwind has already compiled, so the output is unchanged,
 * and `@tailwindcss/webpack` sits in a `webpack()` callback vinext skips when a
 * Turbopack config exists. The config is not evaluated: a Next config that
 * names the loader, or a declared loader package, is enough.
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
// only when it has a `postcss` field. Last comes postcss.config.json, which
// Turbopack reads and vinext loads when Vite finds nothing else.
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
  TURBOPACK_JSON_POSTCSS_CONFIG_FILE,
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
          : "wrangler dev --config dist/server/wrangler.json"
        : "vinext start",
    );

    if (platform === "cloudflare") {
      addScript(
        "deploy",
        !options.legacyWrangler
          ? options.warmCdnCache
            ? "vinext-cloudflare deploy --warm-cache"
            : "vinext-cloudflare deploy"
          : options.warmCdnCache
            ? "vinext-cloudflare deploy --config dist/server/wrangler.json --warm-cache"
            : "vinext-cloudflare deploy --config dist/server/wrangler.json",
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
  hasMDX = false,
): InitDependencyGroups {
  const dependencies = ["vinext"];
  const devDependencies = ["vite@^8", "@vitejs/plugin-react"];
  if (isAppRouter) {
    dependencies.push("react-server-dom-webpack");
    devDependencies.push("@vitejs/plugin-rsc");
  }
  if (platform === "cloudflare") {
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
  // Next.js compiles MDX through @next/mdx's webpack loader, which vinext does
  // not run. The vinext plugin auto-injects @mdx-js/rollup for MDX it detects,
  // but only when the package resolves; otherwise it just warns and the first
  // build fails on the .mdx imports (#3240). It is an optional peer of vinext.
  if (hasMDX) devDependencies.push("@mdx-js/rollup");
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

function addDependencyEntries(root: string, deps: string[], { dev }: { dev: boolean }): string[] {
  if (deps.length === 0) return [];

  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) return [];

  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const targetKey = dev ? "devDependencies" : "dependencies";
  const target = (pkg[targetKey] ??= {});
  const added: string[] = [];

  for (const dep of deps) {
    const { name, version, hasExplicitVersion } = parseDependencySpecifier(dep);
    const existingTarget =
      pkg.dependencies?.[name] !== undefined
        ? pkg.dependencies
        : pkg.devDependencies?.[name] !== undefined
          ? pkg.devDependencies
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

const PNPM_LOCKFILE_DEPENDENCY_SECTIONS = new Set([
  "dependencies",
  "devDependencies",
  "optionalDependencies",
]);

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/**
 * The specifiers pnpm recorded for the project's own dependencies in
 * pnpm-lock.yaml (the nearest one up the tree, as in a workspace). A frozen
 * install compares exactly these against package.json. Reads the
 * `importers.<project>.<section>.<name>.specifier` layout of lockfile v6+, and
 * the top-level sections v6 uses for a single project without `importers`.
 */
function readPnpmLockfileSpecifiers(root: string): Map<string, string> | undefined {
  let lockDir = root;
  while (!fs.existsSync(path.join(lockDir, "pnpm-lock.yaml"))) {
    const parent = path.dirname(lockDir);
    if (parent === lockDir) return undefined;
    lockDir = parent;
  }
  let lines: string[];
  try {
    lines = fs.readFileSync(path.join(lockDir, "pnpm-lock.yaml"), "utf-8").split(/\r?\n/);
  } catch {
    return undefined;
  }

  const indentOf = (line: string) => line.length - line.trimStart().length;
  const keyOf = (line: string) => {
    const trimmed = line.trim();
    return trimmed.endsWith(":") ? unquoteYamlScalar(trimmed.slice(0, -1)) : undefined;
  };
  const isContent = (line: string) => line.trim() !== "" && !line.trimStart().startsWith("#");

  const importerId = toSlash(path.relative(lockDir, root)) || ".";
  let block: string[] = lines;
  let baseIndent = 0;
  const importersIndex = lines.findIndex((line) => line === "importers:");
  if (importersIndex !== -1) {
    let start = -1;
    for (let index = importersIndex + 1; index < lines.length; index++) {
      const line = lines[index];
      if (!isContent(line)) continue;
      if (indentOf(line) === 0) break;
      if (indentOf(line) === 2 && keyOf(line) === importerId) {
        start = index + 1;
        break;
      }
    }
    if (start === -1) return undefined;
    let end = start;
    while (end < lines.length && (!isContent(lines[end]) || indentOf(lines[end]) > 2)) end++;
    block = lines.slice(start, end);
    baseIndent = 4;
  } else if (importerId !== ".") {
    return undefined;
  }

  const specifiers = new Map<string, string>();
  let inDependencySection = false;
  let packageName: string | undefined;
  for (const line of block) {
    if (!isContent(line)) continue;
    const indent = indentOf(line);
    if (indent <= baseIndent) {
      const key = indent === baseIndent ? keyOf(line) : undefined;
      inDependencySection = key !== undefined && PNPM_LOCKFILE_DEPENDENCY_SECTIONS.has(key);
      packageName = undefined;
    } else if (!inDependencySection) {
      continue;
    } else if (indent === baseIndent + 2) {
      packageName = keyOf(line);
    } else if (indent === baseIndent + 4 && packageName !== undefined) {
      const specifier = line.trim().match(/^specifier:\s*(.+)$/)?.[1];
      if (specifier !== undefined) specifiers.set(packageName, unquoteYamlScalar(specifier));
    }
  }
  return specifiers;
}

/**
 * Record in package.json what a pnpm add stopped by blocked build scripts
 * (ERR_PNPM_IGNORED_BUILDS) left out. pnpm has already resolved the packages,
 * written pnpm-lock.yaml and linked node_modules, but exits before saving
 * package.json. The project then builds locally while every frozen install
 * (CI, Cloudflare builds) fails with ERR_PNPM_OUTDATED_LOCKFILE, and
 * `pnpm approve-builds` refuses to run (#3198). Each entry takes the
 * specifier the lockfile recorded, so the two agree; a package the lockfile
 * does not list keeps the requested spec for the follow-up `pnpm install`.
 */
function recordBlockedPnpmInstall(
  root: string,
  deps: string[],
  { dev }: { dev: boolean },
): string[] {
  const lockfileSpecifiers = readPnpmLockfileSpecifiers(root);
  const entries = deps.map((dep) => {
    const { name } = parseDependencySpecifier(dep);
    const locked = lockfileSpecifiers?.get(name);
    return locked === undefined ? dep : `${name}@${locked}`;
  });
  return addDependencyEntries(root, entries, { dev });
}

/** The spec in the manifest sections `isDepInstalled` reads. */
function readDeclaredDependency(root: string, name: string): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    return pkg.dependencies?.[name] ?? pkg.devDependencies?.[name] ?? pkg.peerDependencies?.[name];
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

const ESLINT_CONFIG_FILES = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
];

function eslintIgnoreEntries(platform: InitPlatform, legacyWrangler: boolean): string[] {
  return [
    "dist/**",
    ".vinext/**",
    ...(platform === "cloudflare" ? [legacyWrangler ? ".wrangler/**" : ".cloudflare/**"] : []),
  ];
}

type EslintAstNode = ESTree.Node & { start: number; end: number };

/** Global ignore lists: `globalIgnores([...])` and objects whose only key is `ignores`. */
function findEslintIgnoreLists(node: unknown, lists: EslintAstNode[] = []): EslintAstNode[] {
  if (!node || typeof node !== "object") return lists;
  const current = node as ESTree.Node;
  if (
    current.type === "CallExpression" &&
    current.callee.type === "Identifier" &&
    current.callee.name === "globalIgnores" &&
    current.arguments[0]?.type === "ArrayExpression"
  ) {
    lists.push(current.arguments[0] as EslintAstNode);
  }
  if (current.type === "ObjectExpression" && current.properties.length === 1) {
    const [property] = current.properties;
    if (
      property.type === "Property" &&
      !property.computed &&
      property.key.type === "Identifier" &&
      property.key.name === "ignores" &&
      property.value.type === "ArrayExpression"
    ) {
      lists.push(property.value as EslintAstNode);
    }
  }
  for (const child of Object.values(node)) findEslintIgnoreLists(child, lists);
  return lists;
}

function stringValue(node: unknown): string | undefined {
  const literal = node as ESTree.Node | null;
  return literal?.type === "Literal" && typeof literal.value === "string"
    ? literal.value
    : undefined;
}

/**
 * Add `entries` to the global ignore list that create-next-app copies from
 * eslint-config-next's defaults (`".next/**"`, `"out/**"`, ...), as in
 * packages/create-next-app/templates/<template>/ts/eslint.config.mjs in Next.js 16.
 * Returns the updated source, or undefined when the config has no such list.
 */
export function addEslintIgnores(
  source: string,
  entries: string[],
  fileName = "eslint.config.mjs",
): string | undefined {
  let program: ESTree.Program;
  try {
    program = parseViteConfig(fileName, source);
  } catch {
    return undefined;
  }
  const lists = findEslintIgnoreLists(program.body);
  const ignored = new Set(
    lists.flatMap((list) => (list as ESTree.ArrayExpression).elements.map(stringValue)),
  );
  const missing = entries.filter((entry) => !ignored.has(entry));
  if (missing.length === 0) return source;
  for (const list of lists) {
    const elements = (list as ESTree.ArrayExpression).elements as Array<EslintAstNode | null>;
    const defaults = elements.find((element) => stringValue(element) === ".next/**");
    const last = elements.at(-1);
    if (!defaults || !last) continue;
    // Only a list with one entry per line and a trailing comma, as create-next-app writes it.
    const closing = list.end - 1;
    const closingLineStart = source.lastIndexOf("\n", closing) + 1;
    const indent = source.slice(source.lastIndexOf("\n", defaults.start) + 1, defaults.start);
    if (
      source.slice(last.end, closingLineStart).trim() !== "," ||
      source.slice(closingLineStart, closing).trim() !== "" ||
      indent.trim() !== ""
    ) {
      return undefined;
    }
    const quote = source[defaults.start];
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    const lines = missing.map((entry) => `${indent}${quote}${entry}${quote},${newline}`).join("");
    return (
      source.slice(0, closingLineStart) +
      `${indent}// vinext build output:${newline}${lines}` +
      source.slice(closingLineStart)
    );
  }
  return undefined;
}

/**
 * ESLint's flat config neither reads .gitignore nor skips dot-directories, and
 * eslint-config-next ignores only Next.js output, so `eslint .` would lint the
 * output directories init adds to .gitignore. Add them to the ESLint config.
 */
export function updateEslintIgnores(
  root: string,
  platform: InitPlatform = "node",
  legacyWrangler = false,
): { file: string; entries: string[]; updated: boolean } | undefined {
  const file = ESLINT_CONFIG_FILES.find((name) => fs.existsSync(path.join(root, name)));
  if (!file) return undefined;
  const configPath = path.join(root, file);
  const source = fs.readFileSync(configPath, "utf-8");
  const entries = eslintIgnoreEntries(platform, legacyWrangler);
  const updated = addEslintIgnores(source, entries, file);
  if (updated === undefined) return { file, entries, updated: false };
  if (updated === source) return undefined;
  fs.writeFileSync(configPath, updated, "utf-8");
  return { file, entries, updated: true };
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
 */
async function resolvesToStaticExport(
  root: string,
  viteConfigPath: string | undefined,
): Promise<boolean> {
  let configModule: typeof import("./config/next-config.js");
  let dotenvModule: typeof import("./config/dotenv.js");
  try {
    [configModule, dotenvModule] = await Promise.all([
      import("./config/next-config.js"),
      import("./config/dotenv.js"),
    ]);
  } catch {
    return false;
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
      : await loadNextConfig(configRoot, PHASE_PRODUCTION_BUILD);
    return nextConfig?.output === "export";
  } catch {
    return false;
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
          shell: true,
          // Piped so blocked pnpm build scripts can be detected from the
          // output; the env keeps the echoed output colored on a terminal.
          stdio: ["inherit", "pipe", "pipe"],
          env: getInstallCommandEnv(),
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

  const { isAppRouter: isApp, hasMDX } = detectProject(root);
  const hasCssModules = !options.skipCssModules && scanCssModuleFiles(root);
  // Node init with --force replaces the existing Vite config.
  const tailwindPostcssSetup = getTailwindPostcssSetup(
    root,
    platform === "node" && options.force ? undefined : existingViteConfigPath,
  );
  const pmName = detectPackageManagerName(root);
  const shouldInstall = options.install ?? true;

  const isStaticExport =
    platform === "cloudflare" && (await resolvesToStaticExport(root, existingViteConfigPath));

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
    options.cloudflare?.cdnCache === "response-store" &&
    (options.cloudflare.responseStoreMode ?? "service-binding") === "service-binding";
  const addedScripts = addScripts(root, options.port, platform, {
    deployResponseStore,
    warmCdnCache: options.cloudflare?.warmCdnCache ?? false,
    legacyWrangler: options.cloudflare?.legacyWrangler,
    scriptNames: options.scriptNames,
    // An existing config keeps its own Worker names, so --name isn't applied here either.
    workerName: configKeepingWorkerName ? undefined : options.cloudflare?.name,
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
    today: options._today,
  };
  const platformSetup =
    platform === "cloudflare"
      ? setupCloudflarePlatform(setupContext, cloudflareOptions!)
      : setupNodePlatform(setupContext);
  const { generatedViteConfig, skippedViteConfig, generatedPlatformFiles } = platformSetup;

  if (tailwindPostcssSetup === "generate") {
    fs.writeFileSync(path.join(root, "postcss.config.mjs"), TAILWIND_POSTCSS_CONFIG, "utf-8");
  }

  // ── Step 5: Update .gitignore ──────────────────────────────────────────

  const updatedGitignore = updateGitignore(root, platform, options.cloudflare?.legacyWrangler);
  const eslintIgnores = updateEslintIgnores(
    root,
    platform,
    options.cloudflare?.legacyWrangler ?? false,
  );

  // ── Step 6: Install dependencies last ──────────────────────────────────

  const neededDeps = getInitDependencyGroups(
    isApp,
    platform,
    options.cloudflare,
    hasCssModules,
    tailwindPostcssSetup === "generate" || tailwindPostcssSetup === "install",
    hasMDX,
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
        dependencyEntriesAdded.push(
          ...recordBlockedPnpmInstall(root, reactUpgrade, { dev: false }),
        );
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
      devDependencyEntriesAdded.push(
        ...recordBlockedPnpmInstall(root, pluginReactUpgrade, { dev: true }),
      );
    }
  }

  // A declared @types/node below Vite 8's optional peer range must move before
  // vite installs, or npm stops with ERESOLVE and leaves the project half
  // migrated. It stays in the section the project declares it in.
  const typesNodeUpgrade = getTypesNodeUpgrade(root);
  if (typesNodeUpgrade) {
    const { spec, dev } = typesNodeUpgrade;
    recordUpgrades([spec]);
    console.log(
      `  ${terminalStyle.cyan(terminalStyle.bold(`Upgrading ${dev ? "devDependencies" : "dependencies"}:`))}`,
    );
    console.log(formatList([spec], "    "));
    const entriesAdded = dev ? devDependencyEntriesAdded : dependencyEntriesAdded;
    try {
      if (shouldInstall) {
        const installOutput = await installDeps(root, [spec], exec, { dev });
        if (isApproveBuildsError(installOutput)) dependencyInstallNeedsApproval = true;
      } else {
        entriesAdded.push(...addDependencyEntries(root, [spec], { dev }));
      }
    } catch (error) {
      if (pmName !== "pnpm" || !isApproveBuildsError(error)) throw error;
      dependencyInstallNeedsApproval = true;
      entriesAdded.push(...recordBlockedPnpmInstall(root, [spec], { dev }));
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
      dependencyEntriesAdded.push(
        ...recordBlockedPnpmInstall(root, missingDependencies, { dev: false }),
      );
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
      devDependencyEntriesAdded.push(
        ...recordBlockedPnpmInstall(root, missingDevDependencies, { dev: true }),
      );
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

  // The project is not usable until the blocked builds are approved and the
  // install finishes, so do not report it as complete (#3198).
  console.log(
    dependencyInstallNeedsApproval
      ? `  ${terminalStyle.yellow(terminalStyle.bold("vinext init finished, but dependency installation is incomplete"))}\n`
      : `  ${terminalStyle.green(terminalStyle.bold("vinext init complete!"))}\n`,
  );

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
    if (newName === "next.config.cjs") {
      console.log(
        `    ${terminalStyle.green("\u2713")} Generated next.config.mjs, which loads next.config.cjs for Next.js and vinext`,
      );
    }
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
  if (eslintIgnores?.updated) {
    console.log(
      `    ${terminalStyle.green("\u2713")} Added ${eslintIgnores.entries.map((entry) => JSON.stringify(entry)).join(", ")} to the ignores in ${eslintIgnores.file}`,
    );
  } else if (eslintIgnores) {
    console.log(
      `    ${terminalStyle.yellow("!")} ESLint does not read .gitignore by default; make sure the ignores in ${eslintIgnores.file} include ${eslintIgnores.entries.map((entry) => JSON.stringify(entry)).join(", ")}`,
    );
  }
  if (hasCssModules) {
    console.log(`    ${terminalStyle.green("\u2713")} Configured vite-css-modules for CSS Modules`);
  }
  if (tailwindPostcssSetup === "generate") {
    console.log(
      `    ${terminalStyle.green("\u2713")} Generated postcss.config.mjs for Tailwind CSS`,
    );
  } else if (tailwindPostcssSetup === "manual") {
    console.log(
      `    ${terminalStyle.yellow("!")} Tailwind CSS is set up as a Turbopack loader; to compile it through Vite's CSS pipeline, set up "@tailwindcss/postcss" or "@tailwindcss/vite" for vinext`,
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
      ? !options.cloudflare?.legacyWrangler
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
    dependencyInstallNeedsApproval,
  };
}
