import fs from "node:fs";
import path from "pathslash";
import { createIdResolver, type ESTree, type Plugin } from "vite";
import {
  mayContainDynamicImport,
  parseProgram,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
  staticStringValue,
  walkAst,
} from "./ast-utils.js";
import { canonicalizeFilePath, isPathInsideOrEqual, stripViteModuleQuery } from "../utils/path.js";
import { hasNextJsCondition } from "../utils/next-js-condition.js";
import { installedPackageDir } from "../utils/installed-package.js";
import { packageNameFromSpecifier } from "../utils/package-name.js";
import { isServerEnvironment } from "./environment.js";

type PagesNodeExternalsOptions = {
  getRoot: () => string;
  getPagesDir: () => string | null;
  getAliases: () => Readonly<Record<string, string>>;
  // Trailing `/*` tsconfig patterns, keyed by prefix.
  getTsconfigAliases: () => Readonly<Record<string, string>>;
  // tsconfig keys without `*`, which match only the exact specifier.
  getTsconfigExactAliases: () => Readonly<Record<string, string>>;
  getBundledPackages: () => ReadonlySet<string>;
  isEnabled: () => boolean;
  isCacheComponents: () => boolean;
  /**
   * Whether the deployed server can load `packageName` from `node_modules`.
   * Nitro only copies the packages it traces, so its builds keep the others
   * bundled. Every package can be external when omitted.
   */
  canExternalize?: (packageName: string) => boolean;
};

const FRAMEWORK_PACKAGES = new Set([
  "@vitejs/plugin-react",
  "@vitejs/plugin-rsc",
  "react",
  "react-dom",
  "react-server-dom-webpack",
  "scheduler",
  "vite",
  "vinext",
  // vinext's Pages runtime renders through its own styled-jsx registry, and a
  // page has to share that instance. Next.js likewise pins `styled-jsx/style`
  // to the copy its server uses (packages/next/src/build/handle-externals.ts:279).
  "styled-jsx",
  // Next.js never externalizes `string-hash`, which styled-jsx's compiled
  // output imports (crates/next-taskless/src/patterns.rs:6, NEVER_EXTERNAL_RE).
  "string-hash",
]);

// Mirrors `nodeResolveWithVite`, Vite's "resolve like Node.js": only Node's
// conditions, the `main` field and no aliases, which is how Turbopack checks
// what Node will load (turbopack/crates/turbopack-core/src/resolve/node.rs:10
// and :40). Node 22.12+/20.19+ also match `module-sync` when they can
// `require()` ESM.
const NODE_RESOLVE_OPTIONS = {
  conditions: [
    "node",
    ...((process.features as { require_module?: boolean }).require_module ? ["module-sync"] : []),
  ],
  mainFields: [],
  extensions: [".js", ".json", ".node"],
  preserveSymlinks: false,
  tsconfigPaths: false,
  external: [],
  noExternal: true as const,
  dedupe: [],
} satisfies Parameters<typeof createIdResolver>[1];

/**
 * The React entries a dependency loaded from node_modules must share with the
 * SSR bundle when `transpilePackages` bundles React there (the SSR build
 * otherwise leaves `react` and `react-dom` external). Next.js never bundles
 * React for the Pages Router (packages/next/src/build/handle-externals.ts:187,
 * `reactPackagesRegex`), so its externals always load the same copy; vinext
 * hands them the bundle's modules through server/external-next-shims.ts.
 */
export function bundledReactSpecifiers(transpilePackages: readonly string[]): string[] {
  return [
    ...(transpilePackages.includes("react")
      ? ["react", "react/jsx-runtime", "react/jsx-dev-runtime"]
      : []),
    ...(transpilePackages.includes("react-dom") ? ["react-dom", "react-dom/server"] : []),
  ];
}

/** Whether a Pages Router dependency may be loaded from node_modules at all. */
export function isPagesExternalCandidate(
  packageName: string,
  bundledPackages: ReadonlySet<string>,
): boolean {
  return (
    !FRAMEWORK_PACKAGES.has(packageName) &&
    packageName !== "next" &&
    !packageName.startsWith("@vinext/") &&
    !bundledPackages.has(packageName)
  );
}

/**
 * The project's declared dependencies a Pages Router build may leave
 * external. Nitro has to trace them before any server environment is built,
 * so this lists every package that could be.
 */
export function pagesExternalCandidates(
  root: string,
  bundledPackages: ReadonlySet<string>,
): string[] {
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const field of ["dependencies", "optionalDependencies", "devDependencies"]) {
    const entries = manifest[field];
    if (!entries || typeof entries !== "object") continue;
    for (const name of Object.keys(entries)) {
      if (isPagesExternalCandidate(name, bundledPackages)) names.add(name);
    }
  }
  return [...names];
}

function canonicalFile(id: string): string {
  return canonicalizeFilePath(stripViteModuleQuery(id));
}

function findPackageJson(file: string): string | null {
  let directory = path.dirname(file);
  while (true) {
    const candidate = path.join(directory, "package.json");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory || path.basename(directory) === "node_modules") return null;
    directory = parent;
  }
}

/**
 * How Node loads `file`, as Turbopack decides it before externalizing
 * (crates/next-core/src/next_server/resolve.rs:162): `.mjs` is ESM, `.cjs`
 * CommonJS, and `.js` follows the nearest package.json `type`, CommonJS when
 * there is none. Turbopack also externalizes `.json` and `.node` files, which
 * it loads with `require()`. The server bundle loads externals with `import`,
 * where Node needs an import attribute for JSON and can't load addons, so
 * those stay bundled, like the other extensions and an unreadable package.json.
 */
function nodeModuleFormat(file: string): "module" | "commonjs" | null {
  const extension = path.extname(file);
  if (extension === ".mjs") return "module";
  if (extension === ".cjs") return "commonjs";
  if (extension !== ".js") return null;

  const packageJson = findPackageJson(file);
  if (!packageJson) return "commonjs";
  try {
    return (JSON.parse(fs.readFileSync(packageJson, "utf8")) as { type?: unknown }).type ===
      "module"
      ? "module"
      : "commonjs";
  } catch {
    return null;
  }
}

/**
 * The request Node's ESM loader resolves to `file`, or null when it can't.
 * ESM requests are fully specified: a package without `exports` has no
 * extension or directory index lookup for a subpath. Turbopack retries such a
 * subpath with `.js` appended and externalizes that request instead
 * (crates/next-core/src/next_server/resolve.rs:228).
 */
function fullySpecifiedRequest(id: string, packageName: string, file: string): string | null {
  const subpath = id.slice(packageName.length);
  if (!subpath) return id;
  const packageDir = installedPackageDir(file);
  if (packageDir === null) return null;
  const manifest = readPackageJson(path.join(packageDir, "package.json"));
  // `exports` targets are exact files, and Node rejects unlisted subpaths.
  if (manifest?.exports != null) return id;
  const target = path.join(packageDir, subpath.slice(1));
  if (file === target) return id;
  if (!id.endsWith(".js") && file === `${target}.js`) return `${id}.js`;
  return null;
}

function readPackageJson(file: string): { exports?: unknown; imports?: unknown } | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as { exports?: unknown; imports?: unknown };
  } catch {
    return null;
  }
}

// Whether the installed package that `file` belongs to uses the `next-js`
// condition, which Node does not resolve for external packages. `#imports`
// resolve from the nearest package scope, which can be nested in the package.
function usesNextJsCondition(file: string): boolean {
  const marker = "/node_modules/";
  const index = file.lastIndexOf(marker) + marker.length;
  const parts = file.slice(index).split("/");
  const packageDir =
    file.slice(0, index) + parts.slice(0, parts[0].startsWith("@") ? 2 : 1).join("/");
  const root = readPackageJson(path.join(packageDir, "package.json"));
  const scopeFile = findPackageJson(file);
  const scope = scopeFile ? readPackageJson(scopeFile) : null;
  return (
    hasNextJsCondition(root?.exports) ||
    hasNextJsCondition(root?.imports) ||
    hasNextJsCondition(scope?.imports)
  );
}

function matchesAlias(id: string, aliases: Readonly<Record<string, string>>): boolean {
  return Object.keys(aliases).some((alias) => id === alias || id.startsWith(`${alias}/`));
}

function moduleDependencySpecifiers(code: string, id: string): string[] {
  let ast: ESTree.Program;
  try {
    ast = parseProgram(code, { lang: scriptParserLanguage(id) ?? "jsx" });
  } catch {
    return [];
  }

  const specifiers: string[] = [];
  const seen = new Set<string>();
  const addStaticSource = (source: ESTree.Node | null): void => {
    const specifier = staticStringValue(source);
    if (specifier === null || seen.has(specifier)) return;
    seen.add(specifier);
    specifiers.push(specifier);
  };

  for (const statement of ast.body) {
    if (
      statement.type === "ImportDeclaration" ||
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportAllDeclaration"
    ) {
      if (statement.type === "ImportDeclaration" && statement.importKind === "type") continue;
      if (statement.type !== "ImportDeclaration" && statement.exportKind === "type") continue;
      addStaticSource(statement.source);
    }
  }

  if (!mayContainDynamicImport(code)) return specifiers;

  const visitDynamicImports = (node: ESTree.Node): void => {
    if (node.type === "ImportExpression") {
      // Only statically known requests participate in the build graph. Never
      // guess at variable or interpolated dynamic imports.
      addStaticSource(node.source);
    }
  };

  for (const statement of ast.body) {
    walkAst(statement, visitDynamicImports);
  }
  return specifiers;
}

/**
 * Load the `node_modules` dependencies of Pages Router files from
 * `node_modules` at runtime, as Next.js does unless
 * `bundlePagesRouterDependencies` is set: webpack externalizes them for every
 * non-App layer (packages/next/src/build/handle-externals.ts:387), and
 * Turbopack installs `ExternalCjsModulesResolvePlugin` with
 * `AllExcept(transpilePackages + optimizePackageImports)` in Pages contexts
 * (crates/next-core/src/next_server/context.rs:209). The caller disables the
 * plugin when the option is on.
 *
 * The rules follow Turbopack's plugin (crates/next-core/src/next_server/resolve.rs):
 * a bare request from the app's own code (not from inside `node_modules`)
 * that Node resolves from the importer. An ESM file is external. A CommonJS
 * file is external when Node's `require` resolution selects the same file as
 * its `import` resolution; otherwise the package ships different code per
 * condition and stays bundled. Loading such packages natively keeps
 * `__dirname`, `require.resolve` and stack-based lookups (`bindings`) pointing
 * into the installed package. vinext's output loads externals with `import`,
 * so the CommonJS check applies to `require()` requests too, and the file
 * Vite bundled must be the one Node loads.
 */
export function createPagesNodeExternalsPlugin(options: PagesNodeExternalsOptions): Plugin {
  let resolveNodeImport: ReturnType<typeof createIdResolver> | undefined;
  let resolveNodeRequire: ReturnType<typeof createIdResolver> | undefined;
  const pagesOwnedModulesByEnvironment = new Map<string, Set<string>>();
  const pagesOwnedModulesFor = (environmentName: string): Set<string> => {
    let modules = pagesOwnedModulesByEnvironment.get(environmentName);
    if (!modules) {
      modules = new Set<string>();
      pagesOwnedModulesByEnvironment.set(environmentName, modules);
    }
    return modules;
  };
  // `canonicalFile` is a realpath call, and the resolve hook asks it for the
  // importer and the pages directory on every resolution of a build: the same
  // few thousand paths, over and over. Files don't move during a build, so
  // each path is resolved once per build pass.
  const canonicalFiles = new Map<string, string>();
  const canonical = (id: string): string => {
    let file = canonicalFiles.get(id);
    if (file === undefined) {
      file = canonicalFile(id);
      canonicalFiles.set(id, file);
    }
    return file;
  };
  // Whether a canonical file is the pages directory or inside it, asked on
  // every transform and resolution of the same files. Keyed by the pages
  // directory too, so a new one never reads an old answer.
  const insidePagesDir = new Map<string, boolean>();
  const isInsidePagesDir = (pagesDir: string, file: string): boolean => {
    const key = `${pagesDir}\0${file}`;
    let inside = insidePagesDir.get(key);
    if (inside === undefined) {
      inside = isPathInsideOrEqual(canonical(pagesDir), file);
      insidePagesDir.set(key, inside);
    }
    return inside;
  };
  // A Pages-owned file's dependency specifiers, by the text they were read
  // from: every server environment transforms the same files. An edited file
  // is read anew.
  const dependencySpecifiers = new Map<string, { code: string; specifiers: string[] }>();
  const cachedDependencySpecifiers = (code: string, file: string): string[] => {
    const cached = dependencySpecifiers.get(file);
    if (cached?.code === code) return cached.specifiers;
    const specifiers = moduleDependencySpecifiers(code, file);
    dependencySpecifiers.set(file, { code, specifiers });
    return specifiers;
  };

  return {
    name: "vinext:pages-node-externals",
    // Vite's dev module runner resolves dependencies itself. Marking native
    // ESM packages external there bypasses its fixture/project resolver and
    // produces ERR_LOAD_URL; only production bundles need this external seam.
    apply: "build",
    enforce: "pre",
    configResolved(config) {
      resolveNodeImport = createIdResolver(config, { ...NODE_RESOLVE_OPTIONS, isRequire: false });
      resolveNodeRequire = createIdResolver(config, { ...NODE_RESOLVE_OPTIONS, isRequire: true });
    },
    buildStart() {
      canonicalFiles.clear();
      insidePagesDir.clear();
    },
    applyToEnvironment(environment) {
      return (
        options.isEnabled() && options.getPagesDir() !== null && isServerEnvironment(environment)
      );
    },
    transform: {
      // Alias plugins resolve before user resolveId hooks, so follow static
      // import edges here while the original specifiers are still available.
      // This preserves Pages ownership through relative, tsconfig-path, and
      // other project-local imports before Rolldown traverses the module.
      filter: {
        id: {
          include: SCRIPT_MODULE_ID_RE,
          exclude: /\/node_modules\//,
        },
      },
      async handler(code, id) {
        const environment = this.environment;
        if (!options.isEnabled() || !environment || environment.name === "client") return null;

        const pagesDir = options.getPagesDir();
        if (!pagesDir) return null;

        const cleanId = canonical(id);
        if (!path.isAbsolute(cleanId) || cleanId.includes("/node_modules/")) {
          return null;
        }

        const pagesOwnedModules = pagesOwnedModulesFor(environment.name);
        if (!isInsidePagesDir(pagesDir, cleanId) && !pagesOwnedModules.has(cleanId)) {
          return null;
        }

        pagesOwnedModules.add(cleanId);
        for (const specifier of cachedDependencySpecifiers(code, cleanId)) {
          const resolved = await this.resolve(specifier, id, { skipSelf: true });
          if (!resolved || resolved.external) continue;
          const resolvedFile = canonical(resolved.id);
          if (path.isAbsolute(resolvedFile) && !resolvedFile.includes("/node_modules/")) {
            pagesOwnedModules.add(resolvedFile);
          }
        }
        return null;
      },
    },
    resolveId: {
      // Relative edges retain the cheap resolve-time ownership path, including
      // imports emitted by non-script transforms such as MDX. Bare requests
      // are resolved below both to seed local alias targets and to make the
      // final externalization decision.
      filter: { id: /^(?:\.\.?\/|(?![./\\]|[a-zA-Z][\w+.-]*:)[\w@])/ },
      async handler(id, importer) {
        const environment = this.environment;
        if (!options.isEnabled() || !environment || environment.name === "client" || !importer) {
          return null;
        }

        const pagesDir = options.getPagesDir();
        if (!pagesDir) return null;

        const pagesOwnedModules = pagesOwnedModulesFor(environment.name);
        const cleanImporter = canonical(importer);
        const importerIsPagesOwned =
          path.isAbsolute(cleanImporter) &&
          (isInsidePagesDir(pagesDir, cleanImporter) || pagesOwnedModules.has(cleanImporter));
        if (!importerIsPagesOwned) {
          return null;
        }

        if (id.startsWith(".")) {
          const resolved = await this.resolve(id, importer, { skipSelf: true });
          if (resolved && !resolved.external) {
            const resolvedFile = canonical(resolved.id);
            if (path.isAbsolute(resolvedFile) && !resolvedFile.includes("/node_modules/")) {
              pagesOwnedModules.add(resolvedFile);
            }
          }
          return null;
        }

        const packageName = packageNameFromSpecifier(id);
        if (!packageName || !isPagesExternalCandidate(packageName, options.getBundledPackages())) {
          return null;
        }

        if (
          matchesAlias(id, options.getAliases()) ||
          matchesAlias(id, options.getTsconfigAliases()) ||
          Object.hasOwn(options.getTsconfigExactAliases(), id)
        ) {
          const aliased = await this.resolve(id, importer, { skipSelf: true });
          if (aliased && !aliased.external) {
            const aliasedFile = canonical(aliased.id);
            if (path.isAbsolute(aliasedFile) && !aliasedFile.includes("/node_modules/")) {
              pagesOwnedModules.add(aliasedFile);
            }
          }
          return null;
        }

        const resolved = await this.resolve(id, importer, { skipSelf: true });
        if (!resolved || resolved.external) return null;
        const resolvedFile = canonical(resolved.id);
        if (!path.isAbsolute(resolvedFile)) return null;
        // Vite's native tsconfig/baseUrl resolver can resolve a bare-looking
        // request without materializing it in resolve.alias. Preserve Pages
        // ownership across that local edge before considering npm externals.
        if (!resolvedFile.includes("/node_modules/")) {
          pagesOwnedModules.add(resolvedFile);
          return null;
        }
        if (options.canExternalize && !options.canExternalize(packageName)) return null;
        // With Cache Components, Vite resolves the `next-js` condition but Node
        // would not, so packages that use it stay bundled.
        if (
          options.isCacheComponents() &&
          environment.config.resolve.conditions?.includes("next-js") &&
          usesNextJsCondition(resolvedFile)
        ) {
          return null;
        }

        const nodeResolve = async (
          request: string,
          from: string,
          isRequire: boolean,
        ): Promise<string | null> => {
          const resolver = isRequire ? resolveNodeRequire : resolveNodeImport;
          const nodeResolved = resolver ? await resolver(environment, request, from) : undefined;
          if (!nodeResolved) return null;
          const file = canonical(nodeResolved);
          return path.isAbsolute(file) ? file : null;
        };

        // What Node's ESM loader selects for the request, which is how the
        // server output loads it.
        let request = id;
        let nodeFile = await nodeResolve(request, importer, false);
        if (!nodeFile && id !== packageName && !id.endsWith(".js")) {
          request = `${id}.js`;
          nodeFile = await nodeResolve(request, importer, false);
        }
        if (!nodeFile) return null;
        const fullySpecified = fullySpecifiedRequest(request, packageName, nodeFile);
        if (!fullySpecified) return null;
        request = fullySpecified;

        const format = nodeModuleFormat(nodeFile);
        if (format === null) return null;
        if (format === "commonjs") {
          // A CommonJS file whose `require` resolution differs is likely a
          // package missing `type: module`, so Turbopack bundles it unless
          // explicitly external (resolve.rs:272). The bundle was compiled
          // against Vite's file, so Node must load that same file.
          if (nodeFile !== resolvedFile) return null;
          if ((await nodeResolve(request, importer, true)) !== nodeFile) return null;
        }

        // A nested dependency must stay bundled when resolving the same request
        // from the app root selects another installed version. External output
        // is relocated next to the root node_modules tree at runtime.
        const rootImporter = path.join(options.getRoot(), "__vinext_external_resolve__.js");
        const rootResolved = await this.resolve(id, rootImporter, { skipSelf: true });
        if (
          !rootResolved ||
          rootResolved.external ||
          canonical(rootResolved.id) !== resolvedFile ||
          (await nodeResolve(request, rootImporter, false)) !== nodeFile
        ) {
          return null;
        }

        return { id: request, external: true };
      },
    },
  };
}
