import fs from "node:fs";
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
const STYLED_JSX_STYLE_IDS = new Set(["styled-jsx/style", "styled-jsx/style.js"]);
// Server environments render `<style jsx>` through this wrapper so Pages
// renders can collect the styles without importing styled-jsx themselves.
const SERVER_STYLE_ID = "\0vinext:styled-jsx-server-style";
// The file `styled-jsx` and `styled-jsx/style` re-export.
const RUNTIME_FILE = "styled-jsx/dist/index";
const RUNTIME_IDS = new Set(["styled-jsx", "styled-jsx/index", "styled-jsx/index.js"]);
// Server environments evaluate that file through this module.
const SERVER_RUNTIME_ID = "\0vinext:styled-jsx-server-runtime";
const VIRTUAL_ID_RE = /^\0vinext:styled-jsx-server-(?:style|runtime)$/;

/**
 * An ES module that runs styled-jsx's CommonJS runtime with the React of the
 * environment that imports it, as `require()` would. Dev server environments
 * would otherwise evaluate the raw CommonJS file as ESM, and prebundling it
 * for every app would slow down every dev cold start. Its only imports are
 * `react` and the empty `client-only` (Next.js's SSR layer resolves
 * `client-only` to that empty module too), plus the Pages style collector.
 *
 * Next.js wraps every Pages render in a root `<StyleRegistry>`. Here the
 * render's collector holds that root registry: `useStyleRegistry()` returns
 * it and a `<StyleRegistry>` joins it when no other registry is above them,
 * as they would Next.js's. Production builds use this module too.
 */
function createServerRuntimeCode(file: string): string {
  const source = fs.readFileSync(file, "utf8");
  return `import React from "react";
import { useStyledJsxCollector } from "vinext/shims/internal/styled-jsx-collector";
const module = { exports: {} };
function require(id) {
  if (id === "react") return React;
  if (id === "client-only") return {};
  throw new Error("[vinext] styled-jsx imports an unsupported module: " + id);
}
(function (exports, require, module) {
${source}
})(module.exports, require, module);
const runtime = module.exports;
export const { createStyleRegistry, style } = runtime;
export function useStyleRegistry() {
  const registry = runtime.useStyleRegistry();
  const collector = useStyledJsxCollector();
  if (registry || !collector) return registry;
  return collector.getRegistry(createStyleRegistry);
}
export function StyleRegistry(props) {
  const root = runtime.useStyleRegistry();
  const collector = useStyledJsxCollector();
  if (root || !collector) return React.createElement(runtime.StyleRegistry, props);
  return React.createElement(runtime.StyleRegistry, {
    ...props,
    registry: collector.getRegistry(createStyleRegistry),
  });
}
export default { ...runtime, StyleRegistry, useStyleRegistry };
`;
}
const SERVER_STYLE_CODE = `import styledJsx from "styled-jsx";
import { useStyledJsxCollector } from "vinext/shims/internal/styled-jsx-collector";
const { style: JSXStyle, createStyleRegistry } = styledJsx;
// Next.js's root StyleRegistry receives every style of a Pages render: a
// nested StyleRegistry reuses it (styled-jsx prefers the root registry). The
// collector owns that root registry, so it takes styles below a nested
// registry too, and before the runtime has registered.
export default function ServerJSXStyle(props) {
  const collector = useStyledJsxCollector();
  if (collector) {
    collector.add(props, createStyleRegistry);
    return null;
  }
  return JSXStyle(props);
}
ServerJSXStyle.dynamic = JSXStyle.dynamic;
`;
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

/** Environments that server-render React with React DOM (not the RSC graph). */
function rendersServerStyles(environment: { name: string; config: { consumer: string } }): boolean {
  return environment.config.consumer === "server" && environment.name !== "rsc";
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

  function resolveRuntime(source: string): string | null {
    try {
      const resolved = getNextRequire()?.resolve(source);
      if (resolved) return resolved;
    } catch {}

    try {
      return createProjectRequire(projectRoot).resolve(source);
    } catch {
      return null;
    }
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
      filter: { id: STYLED_JSX_IMPORT_RE },
      async handler(source, _importer, resolveOptions) {
        const serverStyles = rendersServerStyles(this.environment);
        if (serverStyles && STYLED_JSX_STYLE_IDS.has(source) && resolveRuntime(source)) {
          return SERVER_STYLE_ID;
        }
        if (serverStyles && RUNTIME_IDS.has(source) && resolveRuntime(RUNTIME_FILE)) {
          return SERVER_RUNTIME_ID;
        }

        const packageJson = getNextPackageJson();
        if (development && packageJson && this.environment.name === "client") {
          // An absolute path would bypass the dev dependency optimizer and
          // serve the raw CommonJS file. Resolving the bare id as Next would
          // import it picks up the copy prebundled by configResolved instead.
          return this.resolve(source, packageJson, { ...resolveOptions, skipSelf: true });
        }

        return resolveRuntime(source);
      },
    },
    load: {
      filter: { id: VIRTUAL_ID_RE },
      handler(id) {
        if (id === SERVER_STYLE_ID) return SERVER_STYLE_CODE;
        const file = resolveRuntime(RUNTIME_FILE);
        return file ? createServerRuntimeCode(file) : null;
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
          // Next.js's transform otherwise removes a page's data functions
          // (getServerSideProps, getStaticProps), which only its client
          // bundles do. vinext strips them from client modules itself.
          disableNextSsg: true,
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
        return { code: result.code, map: result.map ?? null };
      },
    },
  };
}
