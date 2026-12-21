import fs from "node:fs";
import path from "pathslash";
import { isUnknownRecord } from "../utils/record.js";

// Keep in sync with Next.js 16.2.6:
// packages/next/src/lib/server-external-packages.jsonc
const DEFAULT_SERVER_EXTERNAL_PACKAGES = [
  "@alinea/generated",
  "@appsignal/nodejs",
  "@aws-sdk/client-s3",
  "@aws-sdk/s3-presigned-post",
  "@blockfrost/blockfrost-js",
  "@highlight-run/node",
  "@huggingface/transformers",
  "@jpg-store/lucid-cardano",
  "@libsql/client",
  "@mikro-orm/core",
  "@mikro-orm/knex",
  "@node-rs/argon2",
  "@node-rs/bcrypt",
  "@prisma/client",
  "@react-pdf/renderer",
  "@sentry/profiling-node",
  "@sparticuz/chromium",
  "@sparticuz/chromium-min",
  "@statsig/statsig-node-core",
  "@swc/core",
  "@xenova/transformers",
  "@zenstackhq/runtime",
  "argon2",
  "autoprefixer",
  "aws-crt",
  "bcrypt",
  "better-sqlite3",
  "canvas",
  "chromadb-default-embed",
  "config",
  "cpu-features",
  "cypress",
  "dd-trace",
  "eslint",
  "express",
  "firebase-admin",
  "htmlrewriter",
  "import-in-the-middle",
  "isolated-vm",
  "jest",
  "jsdom",
  "keyv",
  "libsql",
  "mdx-bundler",
  "mongodb",
  "mongoose",
  "newrelic",
  "next-mdx-remote",
  "next-seo",
  "node-cron",
  "node-pty",
  "node-web-audio-api",
  "onnxruntime-node",
  "oslo",
  "pg",
  "pino",
  "pino-pretty",
  "pino-roll",
  "playwright",
  "playwright-core",
  "postcss",
  "prettier",
  "prisma",
  "puppeteer",
  "puppeteer-core",
  "ravendb",
  "require-in-the-middle",
  "rimraf",
  "sharp",
  "shiki",
  "sqlite3",
  "thread-stream",
  "ts-morph",
  "ts-node",
  "typescript",
  "vscode-oniguruma",
  "webpack",
  "websocket",
  "zeromq",
] as const;

/**
 * OpenTelemetry's instrumentation packages must keep their native package
 * boundaries. In particular, `import-in-the-middle` shares a hook registry
 * between its Node loader and the Hook class imported by OpenTelemetry.
 * Bundling the latter creates a second registry and silently disables ESM
 * instrumentation.
 *
 * Externalizing the project's direct OpenTelemetry dependencies also keeps
 * their transitive IITM/RITM imports resolving from the owning package under
 * strict pnpm, instead of leaving an unresolvable bare import in dist/server.
 */
export function findOpenTelemetryPackages(root: string): string[] {
  return readDirectDependencyNames(root).filter((name) => name.startsWith("@opentelemetry/"));
}

/**
 * The loaders native addons use to find their compiled binary relative to
 * their own installed location. Turbopack models these same modules as
 * well-known functions and resolves the binary itself:
 * turbopack/crates/turbopack-ecmascript/src/analyzer/well_known/kinds.rs
 * (`NodeBindings`, `NodeGypBuild`, `NodePreGypFind`) in Next.js.
 */
const NATIVE_ADDON_LOADERS = ["bindings", "node-gyp-build", "@mapbox/node-pre-gyp", "node-pre-gyp"];

/**
 * Finds the project's direct dependencies that load a native addon: they ship
 * a `binding.gyp` (node-gyp's input), or depend on one of the loaders above.
 *
 * Such a package locates its `.node` binary from the path of the file that
 * calls the loader, so it only works when Node loads it from `node_modules`.
 * Bundled into `dist/server`, the lookup starts from the bundle and fails.
 * Next.js never bundles them either: webpack externalizes Pages Router
 * dependencies, and Turbopack resolves these loaders itself. Externalizing
 * the package that calls the loader keeps the loader's lookup inside it.
 *
 * Only direct dependencies are checked: an external package must resolve
 * from the project root at runtime, and a transitive one may not.
 */
export function findNativeAddonPackages(root: string): string[] {
  return readDirectDependencyNames(root).filter((name) => {
    const packageDir = findInstalledPackageDir(root, name);
    if (!packageDir) return false;
    if (fs.existsSync(path.join(packageDir, "binding.gyp"))) return true;
    const packageJson = readPackageJson(packageDir);
    if (!packageJson) return false;
    return ["dependencies", "optionalDependencies"].some((field) => {
      const dependencies = packageJson[field];
      return (
        isUnknownRecord(dependencies) &&
        NATIVE_ADDON_LOADERS.some((loader) => Object.hasOwn(dependencies, loader))
      );
    });
  });
}

function readPackageJson(dir: string): Record<string, unknown> | null {
  let packageJson: unknown;
  try {
    packageJson = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
  } catch {
    // A missing or malformed package.json has no dependencies to report.
    return null;
  }
  return isUnknownRecord(packageJson) ? packageJson : null;
}

/** Finds `node_modules/<name>` the way Node resolves it from `root`. */
function findInstalledPackageDir(root: string, name: string): string | null {
  let dir = root;
  while (true) {
    const candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readDirectDependencyNames(root: string): string[] {
  const packageJson = readPackageJson(root);
  if (!packageJson) return [];

  const packageNames = new Set<string>();
  for (const field of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    const dependencies = packageJson[field];
    if (!isUnknownRecord(dependencies)) continue;
    for (const packageName of Object.keys(dependencies)) {
      packageNames.add(packageName);
    }
  }

  return [...packageNames];
}

export function mergeServerExternalPackages(
  userPackages: readonly string[] = [],
  transpilePackages: readonly string[] = [],
  additionalDefaults: readonly string[] = [],
): string[] {
  const transpiled = new Set(transpilePackages);
  const conflicts = userPackages.filter((name) => transpiled.has(name));
  if (conflicts.length > 0) {
    throw new Error(
      `The packages specified in the 'transpilePackages' conflict with the 'serverExternalPackages': ${conflicts.join(", ")}`,
    );
  }
  const defaults = [...DEFAULT_SERVER_EXTERNAL_PACKAGES, ...additionalDefaults].filter(
    (name) => !transpiled.has(name),
  );
  return [...new Set([...defaults, ...userPackages])];
}
