import fs from "node:fs";
import MagicString from "magic-string";
import path from "pathslash";
import { createIdResolver, type Plugin } from "vite";
import { packageNameFromSpecifier } from "../utils/package-name.js";
import { canonicalizeFilePath, stripViteModuleQuery } from "../utils/path.js";
import { escapeRegExp } from "../utils/regex.js";
import {
  hasImportAttributes,
  isTypeOnlyImport,
  parseModuleRecord,
  quotedStringAt,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
} from "./ast-utils.js";
import { isServerEnvironment } from "./environment.js";
import { magicStringTransformResult } from "./transform-result.js";

const INTEROP_SPECIFIER_PREFIX = "virtual:vinext-cjs-external-interop:";
const INTEROP_ID_PREFIX = `\0${INTEROP_SPECIFIER_PREFIX}`;

/** The `type` of the package.json that owns `file`, or undefined. */
function packageType(file: string): unknown {
  let directory = path.dirname(file);
  while (true) {
    const candidate = path.join(directory, "package.json");
    if (fs.existsSync(candidate)) {
      try {
        return (JSON.parse(fs.readFileSync(candidate, "utf8")) as { type?: unknown }).type;
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** Whether Node loads `file` as CommonJS. */
function isCommonJsFile(file: string): boolean {
  const extension = path.extname(file);
  if (extension === ".cjs") return true;
  if (extension !== ".js" && extension !== "") return false;
  return packageType(file) !== "module";
}

function matchesSpecifier(entries: readonly (string | RegExp)[], source: string): boolean {
  return entries.some((entry) =>
    typeof entry === "string"
      ? source === entry || source.startsWith(`${entry}/`)
      : entry.test(source),
  );
}

/**
 * Give `serverExternalPackages` that are CommonJS the default export Next.js
 * gives them.
 *
 * Next.js leaves these packages to Node as webpack `commonjs` externals
 * (packages/next/src/build/handle-externals.ts), so a default import of a
 * package compiled with `__esModule` gets `exports.default`. vinext leaves
 * them to Node's ESM loader, whose default export of a CommonJS module is all
 * of `module.exports`: a Babel- or TypeScript-compiled component package
 * rendered its exports object, and React threw "Element type is invalid".
 *
 * Vite hands `resolve.external` to the bundler (and, in dev, to its import
 * analysis), which keeps a configured external without asking plugins to
 * resolve it. So the imports themselves are pointed at a module that
 * re-exports the package and applies webpack's interop to its default export;
 * that module's own import of the package stays external. ESM packages,
 * `require()` calls (already CommonJS), packages that get bundled instead
 * (Workers builds, nested copies, see transitive-externals.ts) and the user's
 * own `ssr.external` entries keep their semantics.
 */
export function createCjsExternalInteropPlugin(options: {
  getRoot: () => string | undefined;
  getExternalPackages: () => readonly string[];
}): Plugin {
  let externalPackages: Set<string> | undefined;
  let rootImporter: string | undefined;
  let importResolver: ReturnType<typeof createIdResolver> | undefined;
  let specifierPrescan: RegExp | undefined;
  // Vite and Rolldown read hook filters once the config is resolved, so the
  // code filter set there keeps this transform's handler off every module
  // that never names an external package. The handler checks it too, so an
  // earlier read would only cost speed.
  const transformFilter: { id: { include: RegExp; exclude: RegExp }; code?: RegExp } = {
    id: { include: SCRIPT_MODULE_ID_RE, exclude: /^\0/ },
  };

  return {
    name: "vinext:cjs-external-interop",
    applyToEnvironment(environment) {
      return isServerEnvironment(environment);
    },

    configResolved(config) {
      const root = options.getRoot();
      externalPackages = new Set(options.getExternalPackages());
      if (!root || externalPackages.size === 0) return;
      rootImporter = path.join(root, "package.json");
      importResolver = createIdResolver(config, {
        external: [],
        isRequire: false,
        noExternal: true,
      });
      specifierPrescan = new RegExp(
        `["'\`](?:${[...externalPackages].map(escapeRegExp).join("|")})(?:/[^"'\`]*)?["'\`]`,
      );
      transformFilter.code = specifierPrescan;
    },

    resolveId: {
      // Ahead of Vite's resolver, which would take it for a package.
      order: "pre",
      filter: { id: new RegExp(`^${escapeRegExp(INTEROP_SPECIFIER_PREFIX)}`) },
      handler(id) {
        return `\0${id}`;
      },
    },

    load: {
      filter: { id: new RegExp(`^${escapeRegExp(INTEROP_ID_PREFIX)}`) },
      handler(id) {
        const source = JSON.stringify(id.slice(INTEROP_ID_PREFIX.length));
        return [
          `import * as namespace from ${source};`,
          `export * from ${source};`,
          "const exports = namespace.default;",
          "export default exports != null && exports.__esModule ? exports.default : exports;",
        ].join("\n");
      },
    },

    transform: {
      // Before Vite's import analysis resolves the module's imports.
      filter: transformFilter,
      async handler(code, id) {
        if (!specifierPrescan?.test(code) || !importResolver || !rootImporter) return null;
        const record = parseModuleRecord(code, scriptParserLanguage(id) ?? "jsx");
        if (!record) return null;

        const sources: { start: number; end: number; value: string }[] = [];
        for (const statement of record.staticImports) {
          const source = statement.moduleRequest;
          if (isTypeOnlyImport(code, statement)) continue;
          if (hasImportAttributes(code, source.end, statement.end)) continue;
          sources.push(source);
        }
        for (const statement of record.staticExports) {
          const source = statement.entries[0]?.moduleRequest;
          if (!source || statement.entries.every((entry) => entry.isType)) continue;
          if (hasImportAttributes(code, source.end, statement.end)) continue;
          sources.push(source);
        }
        for (const { moduleRequest } of record.dynamicImports) {
          const value = quotedStringAt(code, moduleRequest);
          if (value !== null) sources.push({ ...moduleRequest, value });
        }

        const importer = stripViteModuleQuery(id);
        const environment = this.environment;
        const { external, noExternal } = environment.config.resolve;
        const shouldWrap = async (source: string): Promise<boolean> => {
          const packageName = packageNameFromSpecifier(source);
          if (!packageName || !externalPackages?.has(packageName)) return false;
          if (environment.mode === "dev") {
            // Vite's dev import analysis externalizes by config.
            const configured =
              external === true
                ? !(Array.isArray(noExternal) && matchesSpecifier(noExternal, source))
                : matchesSpecifier(external ?? [], source);
            if (!configured) return false;
          } else {
            const resolved = await this.resolve(source, id, { skipSelf: true });
            if (!resolved?.external) return false;
          }
          const file = await importResolver!(environment, source, importer);
          if (!file || !path.isAbsolute(file) || !isCommonJsFile(file)) return false;
          // The wrapper imports the package as the project root resolves it.
          const rootFile = await importResolver!(environment, source, rootImporter!);
          return (
            rootFile !== undefined && canonicalizeFilePath(rootFile) === canonicalizeFilePath(file)
          );
        };

        const decisions = new Map<string, Promise<boolean>>();
        let output: MagicString | undefined;
        for (const source of sources) {
          let decision = decisions.get(source.value);
          if (!decision) {
            decision = shouldWrap(source.value);
            decisions.set(source.value, decision);
          }
          if (!(await decision)) continue;
          output ??= new MagicString(code);
          output.overwrite(
            source.start,
            source.end,
            JSON.stringify(INTEROP_SPECIFIER_PREFIX + source.value),
          );
        }
        return output ? magicStringTransformResult(output) : null;
      },
    },
  };
}
