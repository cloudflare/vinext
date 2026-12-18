import fs from "node:fs";
import path from "pathslash";
import type { ESTree, Plugin } from "vite";
import {
  mayContainDynamicImport,
  parseProgram,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
  staticStringValue,
  walkAst,
} from "./ast-utils.js";
import { canonicalizeFilePath, isPathInsideOrEqual, stripViteModuleQuery } from "../utils/path.js";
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
]);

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

function canNodeImport(file: string): boolean {
  const extension = path.extname(file);
  if (extension === ".mjs") return true;
  if (extension !== ".js") return false;

  const packageJson = findPackageJson(file);
  if (!packageJson) return false;
  try {
    return (
      (JSON.parse(fs.readFileSync(packageJson, "utf8")) as { type?: unknown }).type === "module"
    );
  } catch {
    return false;
  }
}

const STYLED_JSX_DEPENDENCY_FIELDS = [
  "dependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

/**
 * Whether the package a resolved file belongs to declares styled-jsx. Its
 * precompiled components import `styled-jsx/style`, which Next.js resolves to
 * its own styled-jsx (server/require-hook.ts, build/handle-externals.ts), so
 * their rules register in the render's registry. Node would load the
 * package's own copy, outside the Pages render's collector, so such a package
 * stays in the graph, where `vinext:styled-jsx` routes the import to it.
 *
 * The package is the nearest `package.json` with a `name` above the file (a
 * nested one such as `dist/package.json` may only set `type`), found from the
 * resolved file rather than the request, which an alias may name differently.
 */
function declaresStyledJsx(file: string): boolean {
  let directory = path.dirname(file);
  while (path.basename(directory) !== "node_modules") {
    const candidate = path.join(directory, "package.json");
    if (fs.existsSync(candidate)) {
      let manifest: Record<string, unknown>;
      try {
        manifest = JSON.parse(fs.readFileSync(candidate, "utf8")) as Record<string, unknown>;
      } catch {
        return false;
      }
      if (typeof manifest.name === "string") {
        return STYLED_JSX_DEPENDENCY_FIELDS.some((field) => {
          const dependencies = manifest[field];
          return (
            typeof dependencies === "object" &&
            dependencies !== null &&
            Object.hasOwn(dependencies, "styled-jsx")
          );
        });
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
  return false;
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
 * Externalize native ESM dependencies reached from Pages Router files.
 *
 * Next.js and Vite both resolve ESM imports through the package's `import`
 * condition. Keeping a native ESM entry external preserves that condition at
 * runtime and avoids traversing implementation-only dynamic imports during the
 * server build. A `.js` entry in a CommonJS package is deliberately left in
 * Vite's graph: Node cannot import it as ESM, while Rolldown can bundle the
 * selected `import` export just like Turbopack.
 */
export function createPagesNodeExternalsPlugin(options: PagesNodeExternalsOptions): Plugin {
  const pagesOwnedModulesByEnvironment = new Map<string, Set<string>>();
  const pagesOwnedModulesFor = (environmentName: string): Set<string> => {
    let modules = pagesOwnedModulesByEnvironment.get(environmentName);
    if (!modules) {
      modules = new Set<string>();
      pagesOwnedModulesByEnvironment.set(environmentName, modules);
    }
    return modules;
  };

  return {
    name: "vinext:pages-node-externals",
    // Vite's dev module runner resolves dependencies itself. Marking native
    // ESM packages external there bypasses its fixture/project resolver and
    // produces ERR_LOAD_URL; only production bundles need this external seam.
    apply: "build",
    enforce: "pre",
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

        const cleanId = canonicalFile(id);
        if (!path.isAbsolute(cleanId) || cleanId.includes("/node_modules/")) {
          return null;
        }

        const pagesOwnedModules = pagesOwnedModulesFor(environment.name);
        if (
          !isPathInsideOrEqual(canonicalFile(pagesDir), cleanId) &&
          !pagesOwnedModules.has(cleanId)
        ) {
          return null;
        }

        pagesOwnedModules.add(cleanId);
        for (const specifier of moduleDependencySpecifiers(code, cleanId)) {
          const resolved = await this.resolve(specifier, id, { skipSelf: true });
          if (!resolved || resolved.external) continue;
          const resolvedFile = canonicalFile(resolved.id);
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
        const cleanImporter = canonicalFile(importer);
        const importerIsPagesOwned =
          path.isAbsolute(cleanImporter) &&
          (isPathInsideOrEqual(canonicalFile(pagesDir), cleanImporter) ||
            pagesOwnedModules.has(cleanImporter));
        if (!importerIsPagesOwned) {
          return null;
        }

        if (id.startsWith(".")) {
          const resolved = await this.resolve(id, importer, { skipSelf: true });
          if (resolved && !resolved.external) {
            const resolvedFile = canonicalFile(resolved.id);
            if (path.isAbsolute(resolvedFile) && !resolvedFile.includes("/node_modules/")) {
              pagesOwnedModules.add(resolvedFile);
            }
          }
          return null;
        }

        const packageName = packageNameFromSpecifier(id);
        if (
          !packageName ||
          FRAMEWORK_PACKAGES.has(packageName) ||
          id === "next" ||
          id.startsWith("next/") ||
          id.startsWith("vinext/") ||
          id.startsWith("@vinext/") ||
          options.getBundledPackages().has(packageName)
        ) {
          return null;
        }

        if (
          matchesAlias(id, options.getAliases()) ||
          matchesAlias(id, options.getTsconfigAliases()) ||
          Object.hasOwn(options.getTsconfigExactAliases(), id)
        ) {
          const aliased = await this.resolve(id, importer, { skipSelf: true });
          if (aliased && !aliased.external) {
            const aliasedFile = canonicalFile(aliased.id);
            if (path.isAbsolute(aliasedFile) && !aliasedFile.includes("/node_modules/")) {
              pagesOwnedModules.add(aliasedFile);
            }
          }
          return null;
        }

        const resolved = await this.resolve(id, importer, { skipSelf: true });
        if (!resolved || resolved.external) return null;
        const resolvedFile = canonicalFile(resolved.id);
        if (!path.isAbsolute(resolvedFile)) return null;
        // Vite's native tsconfig/baseUrl resolver can resolve a bare-looking
        // request without materializing it in resolve.alias. Preserve Pages
        // ownership across that local edge before considering npm externals.
        if (!resolvedFile.includes("/node_modules/")) {
          pagesOwnedModules.add(resolvedFile);
          return null;
        }
        if (!canNodeImport(resolvedFile) || declaresStyledJsx(resolvedFile)) {
          return null;
        }

        // A nested dependency must stay bundled when resolving the same request
        // from the app root selects another installed version. External output
        // is relocated next to the root node_modules tree at runtime.
        const rootImporter = path.join(options.getRoot(), "__vinext_external_resolve__.js");
        const rootResolved = await this.resolve(id, rootImporter, { skipSelf: true });
        if (
          !rootResolved ||
          rootResolved.external ||
          canonicalFile(rootResolved.id) !== resolvedFile
        ) {
          return null;
        }

        return { id, external: true };
      },
    },
  };
}
