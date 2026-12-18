import { createRequire } from "node:module";
import path, { toSlash } from "pathslash";
import { pathToFileURL } from "node:url";
import type { ESTree, Plugin } from "vite";
import { NODE_MODULES_PATH_RE, stripViteModuleQuery } from "../utils/path.js";
import { parseProgram, SCRIPT_MODULE_ID_RE, walkAst } from "./ast-utils.js";

type NextSwcModule = {
  loadBindings(): Promise<unknown>;
  transform(
    source: string,
    options: Record<string, unknown>,
  ): Promise<{ code: string; map?: string }>;
};

type StyledJsxPluginOptions = {
  importModule?: (url: string) => Promise<NextSwcModule>;
};

const STYLED_JSX_IMPORT_RE = /^styled-jsx(?:\/.*)?$/;
// Browser-side entry points: compiled `<style jsx>` imports `styled-jsx/style`,
// and App Router style registries import `styled-jsx`.
const STYLED_JSX_RUNTIME_IDS = ["styled-jsx", "styled-jsx/style"];
// Dev environments that load the runtime through Vite's dependency optimizer:
// the browser, and the SSR module runner (Pages Router documents and App
// Router client components).
const PREBUNDLED_ENVIRONMENTS = ["client", "ssr"];
// Registers, for the Pages Router server, the registry pieces of the styled-jsx
// copy compiled `styled-jsx/style` imports resolve to. Only server modules
// compiled from `<style jsx>` import it, so apps without styled-jsx never load
// styled-jsx on the server.
const VIRTUAL_STYLED_JSX_REGISTRY_ID = "virtual:vinext-styled-jsx-registry";
const RESOLVED_VIRTUAL_STYLED_JSX_REGISTRY_ID = `\0${VIRTUAL_STYLED_JSX_REGISTRY_ID}`;
const VIRTUAL_STYLED_JSX_REGISTRY_ID_RE = /^virtual:vinext-styled-jsx-registry$/;
const RESOLVED_VIRTUAL_STYLED_JSX_REGISTRY_ID_RE = /^\0virtual:vinext-styled-jsx-registry$/;
const COMPILED_STYLED_JSX_STYLE_RE = /["']styled-jsx\/style["']/;
const STYLED_JSX_SOURCE_RE =
  /(?:<style\b|from\s+["']styled-jsx\/css["']|require\s*\(\s*["']styled-jsx\/css["']\s*\))/;
const STYLED_JSX_CSS_RE =
  /(?:from\s+["']styled-jsx\/css["']|require\s*\(\s*["']styled-jsx\/css["']\s*\))/;

function hasStyledJsxTag(source: string, id: string): boolean {
  const cleanId = stripViteModuleQuery(id);
  const extension = path.extname(cleanId);
  const lang = extension === ".ts" || extension === ".mts" || extension === ".cts" ? "ts" : "tsx";
  let ast: ESTree.Program;
  try {
    ast = parseProgram(source, { lang });
  } catch {
    return false;
  }

  let found = false;
  walkAst(ast, (node) => {
    if (found) return false;
    if (node.type === "JSXOpeningElement") {
      const name = node.name;
      if (name.type === "JSXIdentifier" && name.name === "style") {
        if (
          node.attributes.some((attribute) => {
            if (attribute.type !== "JSXAttribute") return false;
            return attribute.name.type === "JSXIdentifier" && attribute.name.name === "jsx";
          })
        ) {
          found = true;
          return false;
        }
      }
    }
  });
  return found;
}

function createProjectRequire(projectRoot: string) {
  return createRequire(path.join(projectRoot, "package.json"));
}

function resolveNextPackageJson(projectRoot: string): string | null {
  try {
    return toSlash(createProjectRequire(projectRoot).resolve("next/package.json"));
  } catch {
    return null;
  }
}

function parserOptions(id: string): Record<string, unknown> {
  const extension = path.extname(stripViteModuleQuery(id));
  if (extension === ".ts" || extension === ".tsx") {
    return { syntax: "typescript", tsx: extension === ".tsx", decorators: true };
  }
  return { syntax: "ecmascript", jsx: true };
}

export function createStyledJsxPlugin(
  initialProjectRoot: string,
  options: StyledJsxPluginOptions = {},
): Plugin {
  let projectRoot = initialProjectRoot;
  let development = false;
  let nextPackageJson: string | null | undefined;
  let nextRequire: NodeJS.Require | null | undefined;
  let compilerPromise: Promise<NextSwcModule> | null = null;
  const importModule = options.importModule ?? ((url: string) => import(url));

  function getNextPackageJson(): string | null {
    if (nextPackageJson === undefined) nextPackageJson = resolveNextPackageJson(projectRoot);
    return nextPackageJson;
  }

  function getNextRequire(): NodeJS.Require | null {
    if (nextRequire === undefined) {
      const packageJson = getNextPackageJson();
      nextRequire = packageJson ? createRequire(packageJson) : null;
    }
    return nextRequire;
  }

  async function getCompiler(): Promise<NextSwcModule> {
    if (!compilerPromise) {
      const requireFromNext = getNextRequire();
      if (!requireFromNext) {
        throw new Error(
          "[vinext] styled-jsx requires an installed next package so vinext can use its matching compiler.",
        );
      }
      const compilerPath = requireFromNext.resolve("next/dist/build/swc");
      compilerPromise = importModule(pathToFileURL(compilerPath).href).then(async (compiler) => {
        await compiler.loadBindings();
        return compiler;
      });
    }
    return compilerPromise;
  }

  return {
    name: "vinext:styled-jsx",
    enforce: "pre",
    configResolved(config) {
      development = config.command === "serve";
      if (config.root !== projectRoot) {
        projectRoot = config.root;
        nextPackageJson = undefined;
        nextRequire = undefined;
        compilerPromise = null;
      }

      const requireFromNext = development ? getNextRequire() : null;
      if (!requireFromNext) return;
      // styled-jsx ships CommonJS, so the browser, and the dev SSR module
      // runner (which evaluates the modules it inlines as ESM), need the
      // prebundled copy. The dev resolveId below resolves it from Next's
      // package, and Vite never discovers deps imported from inside
      // node_modules, so without these startup includes both get the raw
      // CommonJS file.
      for (const name of PREBUNDLED_ENVIRONMENTS) {
        const environment = config.environments[name];
        const optimizeDeps = environment?.optimizeDeps;
        if (!optimizeDeps) continue;
        const includes = STYLED_JSX_RUNTIME_IDS.filter((id) => {
          try {
            requireFromNext.resolve(id);
            return true;
          } catch {
            return false;
          }
        }).map((id) => `next > ${id}`);
        if (includes.length === 0) continue;
        const external = environment.resolve?.external;
        if (
          name !== "client" &&
          (external === true || (Array.isArray(external) && external.includes("react")))
        ) {
          // An environment that loads React natively must keep it out of the
          // prebundle, or styled-jsx would get a second React copy (hooks then
          // fail). Left external, its require() loads the renderer's instance.
          const rolldownOptions = (optimizeDeps.rolldownOptions ??= {});
          const rolldownExternal = rolldownOptions.external;
          if (rolldownExternal === undefined) rolldownOptions.external = ["react"];
          else if (Array.isArray(rolldownExternal)) {
            if (!rolldownExternal.includes("react")) rolldownExternal.push("react");
          } else continue;
        }
        for (const include of includes) {
          if (!optimizeDeps.include?.includes(include)) (optimizeDeps.include ??= []).push(include);
        }
      }
    },
    resolveId: {
      filter: { id: [STYLED_JSX_IMPORT_RE, VIRTUAL_STYLED_JSX_REGISTRY_ID_RE] },
      async handler(source, _importer, resolveOptions) {
        if (source === VIRTUAL_STYLED_JSX_REGISTRY_ID) {
          return RESOLVED_VIRTUAL_STYLED_JSX_REGISTRY_ID;
        }
        const packageJson = getNextPackageJson();
        if (development && packageJson && PREBUNDLED_ENVIRONMENTS.includes(this.environment.name)) {
          // An absolute path would bypass the dev dependency optimizer and
          // load the raw CommonJS file. Resolving the bare id as Next would
          // import it picks up the copy prebundled by configResolved instead.
          return this.resolve(source, packageJson, { ...resolveOptions, skipSelf: true });
        }

        try {
          return getNextRequire()?.resolve(source) ?? null;
        } catch {}

        try {
          return createProjectRequire(projectRoot).resolve(source);
        } catch {
          return null;
        }
      },
    },
    load: {
      filter: { id: RESOLVED_VIRTUAL_STYLED_JSX_REGISTRY_ID_RE },
      handler() {
        return [
          'import { StyleRegistry, createStyleRegistry } from "styled-jsx";',
          'import { registerStyledJsxRuntime } from "vinext/shims/styled-jsx-registry";',
          "registerStyledJsxRuntime({ StyleRegistry, createStyleRegistry });",
        ].join("\n");
      },
    },
    transform: {
      filter: {
        id: {
          include: SCRIPT_MODULE_ID_RE,
          exclude: NODE_MODULES_PATH_RE,
        },
        code: STYLED_JSX_SOURCE_RE,
      },
      async handler(source, id) {
        if (NODE_MODULES_PATH_RE.test(stripViteModuleQuery(id))) return null;
        const hasStyledJsxCss = STYLED_JSX_CSS_RE.test(source);
        const hasStyledJsxElement = !hasStyledJsxCss && hasStyledJsxTag(source, id);
        if (!hasStyledJsxCss && !hasStyledJsxElement) return null;
        if (!getNextRequire()) {
          throw new Error(
            "[vinext] styled-jsx requires an installed next package so vinext can use its matching compiler.",
          );
        }
        const compiler = await getCompiler();
        const result = await compiler.transform(source, {
          filename: stripViteModuleQuery(id),
          sourceMaps: true,
          module: { type: "es6" },
          styledJsx: { useLightningcss: false },
          jsc: {
            parser: parserOptions(id),
            transform: {
              react: {
                runtime: "automatic",
                development,
                useBuiltins: true,
              },
              optimizer: { simplify: false },
            },
          },
        });
        // Server renders collect the rules of the `<style jsx>` elements this
        // module renders in a registry (see server/pages-styled-jsx.ts), so a
        // server module that renders them registers styled-jsx's runtime.
        // React Server Components can't render them, so `rsc` never does.
        // Appended: a hoisted import that leaves the source map's lines intact.
        const registersRuntime =
          this.environment?.config.consumer === "server" &&
          this.environment.name !== "rsc" &&
          COMPILED_STYLED_JSX_STYLE_RE.test(result.code);
        return {
          code: registersRuntime
            ? `${result.code}\nimport ${JSON.stringify(VIRTUAL_STYLED_JSX_REGISTRY_ID)};\n`
            : result.code,
          map: result.map ?? null,
        };
      },
    },
  };
}
