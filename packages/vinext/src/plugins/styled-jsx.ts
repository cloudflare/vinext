import { createRequire } from "node:module";
import path from "pathslash";
import type { ESTree, Plugin } from "vite";
import { NODE_MODULES_PATH_RE, stripViteModuleQuery } from "../utils/path.js";
import { parseProgram, SCRIPT_MODULE_ID_RE, walkAst } from "./ast-utils.js";
import {
  createNextSwcLoader,
  nextSwcTransformOptions,
  type NextSwcLoader,
  type NextSwcModule,
} from "./next-swc.js";

type StyledJsxPluginOptions = {
  importModule?: (url: string) => Promise<NextSwcModule>;
  /** Share another plugin's loader, so both use one compiler instance. */
  loader?: NextSwcLoader;
};

/**
 * Exports Next's `StyleRegistry`/`createStyleRegistry` for the Pages server
 * render, or nulls when no `next` package provides styled-jsx.
 */
export const STYLED_JSX_RUNTIME_ID = "virtual:vinext-styled-jsx-runtime";
const RESOLVED_STYLED_JSX_RUNTIME_ID = `\0${STYLED_JSX_RUNTIME_ID}`;
// `styled-jsx` and its subpaths, plus the Pages runtime virtual module.
const STYLED_JSX_RESOLVE_RE = /^(?:styled-jsx(?:\/.*)?|virtual:vinext-styled-jsx-runtime)$/;
const RESOLVED_STYLED_JSX_RUNTIME_RE = /^\0virtual:vinext-styled-jsx-runtime$/;
// Browser-side entry points: compiled `<style jsx>` imports `styled-jsx/style`,
// and App Router style registries import `styled-jsx`.
const STYLED_JSX_RUNTIME_IDS = ["styled-jsx", "styled-jsx/style"];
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

export function createStyledJsxPlugin(
  initialProjectRoot: string,
  options: StyledJsxPluginOptions = {},
): Plugin {
  let development = false;
  // The installed Next.js SWC compiler, shared with `compiler.emotion`
  // (plugins/emotion.ts) when vinext passes its loader in.
  const loader =
    options.loader ??
    createNextSwcLoader(initialProjectRoot, { importModule: options.importModule });
  const getNextRequire = () => loader.getNextRequire();
  const getNextPackageJson = () => loader.getNextPackageJson();

  return {
    name: "vinext:styled-jsx",
    enforce: "pre",
    configResolved(config) {
      development = config.command === "serve";
      loader.setProjectRoot(config.root);

      const clientOptimizeDeps = config.environments.client?.optimizeDeps;
      const requireFromNext = development && clientOptimizeDeps ? getNextRequire() : null;
      if (!clientOptimizeDeps || !requireFromNext) return;
      // styled-jsx ships CommonJS, so the browser needs the prebundled copy.
      // The client resolveId below resolves it from Next's package, and Vite
      // never discovers deps imported from inside node_modules, so without
      // these startup includes the browser gets the raw CommonJS file.
      for (const id of STYLED_JSX_RUNTIME_IDS) {
        const include = `next > ${id}`;
        if (clientOptimizeDeps.include?.includes(include)) continue;
        try {
          requireFromNext.resolve(id);
        } catch {
          continue;
        }
        (clientOptimizeDeps.include ??= []).push(include);
      }
    },
    resolveId: {
      filter: { id: STYLED_JSX_RESOLVE_RE },
      async handler(source, _importer, resolveOptions) {
        if (source === STYLED_JSX_RUNTIME_ID) return RESOLVED_STYLED_JSX_RUNTIME_ID;
        const packageJson = getNextPackageJson();
        if (development && packageJson && this.environment.name === "client") {
          // An absolute path would bypass the dev dependency optimizer and
          // serve the raw CommonJS file. Resolving the bare id as Next would
          // import it picks up the copy prebundled by configResolved instead.
          return this.resolve(source, packageJson, { ...resolveOptions, skipSelf: true });
        }

        try {
          return getNextRequire()?.resolve(source) ?? null;
        } catch {}

        try {
          return createProjectRequire(loader.getProjectRoot()).resolve(source);
        } catch {
          return null;
        }
      },
    },
    load: {
      filter: { id: RESOLVED_STYLED_JSX_RUNTIME_RE },
      handler(id) {
        if (id !== RESOLVED_STYLED_JSX_RUNTIME_ID) return null;
        // The Pages server render wraps each page in this registry so
        // `<style jsx>` rules reach the SSR HTML (server/pages-styled-jsx.ts).
        // The bare `styled-jsx` import goes through resolveId above, so it is
        // the same Next-owned instance the compiled `styled-jsx/style` imports
        // use. Without Next's styled-jsx nothing can compile `<style jsx>`
        // (the transform below throws), so there is nothing to collect.
        let hasRuntime = false;
        try {
          hasRuntime = Boolean(getNextRequire()?.resolve("styled-jsx"));
        } catch {}
        return hasRuntime
          ? 'export { StyleRegistry, createStyleRegistry } from "styled-jsx";\n'
          : "export const StyleRegistry = null;\nexport const createStyleRegistry = null;\n";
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
        const compiler = await loader.getCompiler("styled-jsx");
        // The shared options keep `disableNextSsg: true` (see next-swc.ts).
        const result = await compiler.transform(
          source,
          nextSwcTransformOptions({
            id,
            development,
            compilerOptions: loader.getCompilerOptions(),
          }),
        );
        return { code: result.code, map: result.map ?? null };
      },
    },
  };
}
