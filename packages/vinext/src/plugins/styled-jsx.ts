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
// A styled-jsx file a dev server environment loads natively, with its React.
const NATIVE_STYLED_JSX_PREFIX = "\0vinext-styled-jsx-native:";
const NATIVE_STYLED_JSX_ID_RE = /^\0vinext-styled-jsx-native:/;
const JS_IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;
// On the server, every `styled-jsx/style` import (compiled `<style jsx>`,
// including components a dependency ships precompiled) resolves to this
// wrapper around styled-jsx's `JSXStyle`. Outside a styled-jsx registry, it
// registers in the Pages Router render's collector
// (`vinext/shims/styled-jsx-registry`), creating the registry when the
// render's first styled-jsx element renders. Only modules that use styled-jsx
// import it, so apps without styled-jsx never load styled-jsx on the server.
// Next.js aliases both spellings to its styled-jsx (server/require-hook.ts).
const STYLED_JSX_STYLE_IMPORT_RE = /^styled-jsx\/style(?:\.js)?$/;
const VIRTUAL_STYLED_JSX_STYLE_ID = "virtual:vinext-styled-jsx-style";
const RESOLVED_VIRTUAL_STYLED_JSX_STYLE_ID = `\0${VIRTUAL_STYLED_JSX_STYLE_ID}`;
const VIRTUAL_STYLED_JSX_STYLE_ID_RE = /^virtual:vinext-styled-jsx-style$/;
const RESOLVED_VIRTUAL_STYLED_JSX_STYLE_ID_RE = /^\0virtual:vinext-styled-jsx-style$/;
const STYLED_JSX_STYLE_WRAPPER = `import { createElement, useContext } from "react";
import JSXStyle from "styled-jsx/style";
import { StyleRegistry, createStyleRegistry, useStyleRegistry } from "styled-jsx";
import { StyledJsxCollectorContext } from "vinext/shims/styled-jsx-registry";

export default function VinextJSXStyle(props) {
  const registry = useStyleRegistry();
  const collector = useContext(StyledJsxCollectorContext);
  if (registry || !collector) return createElement(JSXStyle, props);
  collector.registry ??= createStyleRegistry();
  return createElement(StyleRegistry, { registry: collector.registry }, createElement(JSXStyle, props));
}
VinextJSXStyle.dynamic = JSXStyle.dynamic;
`;
// On the server, the app's own `styled-jsx` imports resolve to this wrapper.
// In Next.js, the Pages render's registry is the outermost styled-jsx
// registry: `useStyleRegistry()` returns it anywhere in the tree, and
// styled-jsx's `StyleRegistry` takes the registry it finds in context before
// its `registry` prop, so an app's `StyleRegistry` reuses the render's. In a
// vinext Pages render, the wrapper hands styled-jsx the render's registry
// instead, so an app-configured registry is ignored there as in Next.js.
// Outside a Pages render (no collector), it is styled-jsx's own.
const VIRTUAL_STYLED_JSX_ID = "virtual:vinext-styled-jsx";
const RESOLVED_VIRTUAL_STYLED_JSX_ID = `\0${VIRTUAL_STYLED_JSX_ID}`;
const RESOLVED_VIRTUAL_STYLED_JSX_ID_RE = /^\0virtual:vinext-styled-jsx$/;
const VIRTUAL_STYLED_JSX_IMPORTER_RE = /^\0virtual:vinext-styled-jsx(?:-style)?$/;
const STYLED_JSX_WRAPPER = `import { createElement, useContext } from "react";
import {
  StyleRegistry as StyledJsxStyleRegistry,
  createStyleRegistry,
  useStyleRegistry as useStyledJsxStyleRegistry,
} from "styled-jsx";
import style from "${VIRTUAL_STYLED_JSX_STYLE_ID}";
import { StyledJsxCollectorContext } from "vinext/shims/styled-jsx-registry";

export function useStyleRegistry() {
  const registry = useStyledJsxStyleRegistry();
  const collector = useContext(StyledJsxCollectorContext);
  if (registry || !collector) return registry;
  return (collector.registry ??= createStyleRegistry());
}
export function StyleRegistry(props) {
  const collector = useContext(StyledJsxCollectorContext);
  if (!collector) return createElement(StyledJsxStyleRegistry, props);
  collector.registry ??= createStyleRegistry();
  return createElement(StyledJsxStyleRegistry, { ...props, registry: collector.registry });
}
export { createStyleRegistry, style };
export default { StyleRegistry, createStyleRegistry, useStyleRegistry, style };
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

/**
 * Server renders collect the rules of the `<style jsx>` elements in a
 * per-render registry (see server/pages-styled-jsx.ts). React Server
 * Components can't render them, so `rsc` keeps styled-jsx's own.
 */
function collectsStyles(
  environment: { name: string; config: { consumer: string } } | undefined,
): boolean {
  return environment?.config.consumer === "server" && environment.name !== "rsc";
}

function loadsReactNatively(environment: {
  name: string;
  config: { consumer: string; resolve: { external: string[] | true } };
}): boolean {
  if (environment.config.consumer !== "server" || environment.name === "rsc") return false;
  const external = environment.config.resolve.external;
  return external === true || external.includes("react");
}

/**
 * An ESM wrapper that loads a styled-jsx CommonJS file with Node's require, so
 * `styled-jsx` and `styled-jsx/style` share one native instance (and one React
 * context), and its `require("react")` gets the natively loaded React.
 */
function createNativeStyledJsxModule(file: string): string {
  const exportNames = Object.keys(createRequire(file)(file) as object).filter(
    (name) => name !== "default" && JS_IDENTIFIER_RE.test(name),
  );
  return [
    'import { createRequire } from "node:module";',
    `const styledJsx = createRequire(${JSON.stringify(file)})(${JSON.stringify(file)});`,
    "export default styledJsx;",
    ...(exportNames.length > 0 ? [`export const { ${exportNames.join(", ")} } = styledJsx;`] : []),
  ].join("\n");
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
      filter: { id: [STYLED_JSX_IMPORT_RE, VIRTUAL_STYLED_JSX_STYLE_ID_RE] },
      async handler(source, importer, resolveOptions) {
        if (source === VIRTUAL_STYLED_JSX_STYLE_ID) return RESOLVED_VIRTUAL_STYLED_JSX_STYLE_ID;
        if (
          (source === "styled-jsx" || STYLED_JSX_STYLE_IMPORT_RE.test(source)) &&
          importer &&
          !VIRTUAL_STYLED_JSX_IMPORTER_RE.test(importer) &&
          collectsStyles(this.environment)
        ) {
          return source === "styled-jsx"
            ? RESOLVED_VIRTUAL_STYLED_JSX_ID
            : RESOLVED_VIRTUAL_STYLED_JSX_STYLE_ID;
        }
        const packageJson = getNextPackageJson();
        if (development && packageJson && this.environment.name === "client") {
          // An absolute path would bypass the dev dependency optimizer and
          // serve the raw CommonJS file. Resolving the bare id as Next would
          // import it picks up the copy prebundled by configResolved instead.
          return this.resolve(source, packageJson, { ...resolveOptions, skipSelf: true });
        }

        let resolvedFromNext: string | undefined;
        try {
          resolvedFromNext = getNextRequire()?.resolve(source);
        } catch {
          // Not resolvable from Next.js; try the project below.
        }
        if (resolvedFromNext) {
          // The dev module runner evaluates the modules it inlines as ESM, so
          // it can't run styled-jsx's CommonJS files. A server environment
          // that loads React natively (Node dev) loads styled-jsx natively too,
          // through a wrapper that requires it, so it shares that React.
          if (development && loadsReactNatively(this.environment)) {
            return `${NATIVE_STYLED_JSX_PREFIX}${toSlash(resolvedFromNext)}`;
          }
          return resolvedFromNext;
        }

        try {
          return createProjectRequire(projectRoot).resolve(source);
        } catch {
          return null;
        }
      },
    },
    load: {
      filter: {
        id: [
          RESOLVED_VIRTUAL_STYLED_JSX_STYLE_ID_RE,
          RESOLVED_VIRTUAL_STYLED_JSX_ID_RE,
          NATIVE_STYLED_JSX_ID_RE,
        ],
      },
      handler(id) {
        if (id.startsWith(NATIVE_STYLED_JSX_PREFIX)) {
          return createNativeStyledJsxModule(id.slice(NATIVE_STYLED_JSX_PREFIX.length));
        }
        if (id === RESOLVED_VIRTUAL_STYLED_JSX_ID) return STYLED_JSX_WRAPPER;
        return STYLED_JSX_STYLE_WRAPPER;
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
        return { code: result.code, map: result.map ?? null };
      },
    },
  };
}
