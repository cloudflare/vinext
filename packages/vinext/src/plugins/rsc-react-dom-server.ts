import fs from "node:fs";
import path, { toSlash } from "pathslash";
import type { Plugin } from "vite";
import { stripViteModuleQuery } from "../utils/path.js";

/**
 * Route handlers and Server Components run in the RSC environment, which
 * resolves React with the `react-server` condition. There react-dom's export
 * map points `react-dom/server` and `react-dom/static` at entries that only
 * throw "react-dom/server is not supported in React Server Components", so a
 * route handler that renders HTML through a library (such as
 * @react-email/render) fails.
 *
 * Next.js aliases them in its React Server layer to React's real Fizz builds,
 * the Node build on Node and the edge build on edge
 * (packages/next/src/build/create-compiler-aliases.ts), and gives that Fizz
 * build a client build of React of its own, as Fizz cannot render with the
 * `react-server` build (crates/next-core/src/next_import_map.rs: "Needed to
 * make `react-dom/server` work"). This does the same: the Fizz files, and the
 * `react` and `react-dom` they load, resolve without the `react-server`
 * condition, as a separate React instance inside the RSC module graph.
 */

type ReactDomFizzEntry = "server" | "static";

/** Requests for react-dom's Fizz entries, with an optional explicit build. */
const FIZZ_REQUEST_RE = /^react-dom\/(server|static)(?:\.(node|edge|browser|bun))?$/;

/**
 * The `react-server` stubs those requests resolve to. The dependency optimizer
 * resolves its `include` entries before its Rolldown plugins run, so there the
 * entry arrives as the stub's path.
 */
const FIZZ_STUB_RE =
  /[\\/]node_modules[\\/]react-dom[\\/](server|static)(?:\.(node|edge|browser|bun))?\.react-server\.js$/;

/** Files of react-dom's client builds, the Fizz entries among them. */
const REACT_DOM_CLIENT_FILE_RE = /\/node_modules\/react-dom\/(?:cjs\/)?(?![^/]*react-server)[^/]+$/;

/** Matches every request {@link resolveRscFizzRequest} may redirect. */
const RSC_FIZZ_RESOLVE_FILTER = new RegExp(
  `^react(?:-dom)?$|${FIZZ_REQUEST_RE.source}|${FIZZ_STUB_RE.source}`,
);

type ResolvePackageJson = (
  packageName: "react" | "react-dom",
  importer: string | undefined,
) => Promise<string | undefined>;

/**
 * Where a request in the RSC environment resolves when it belongs to React's
 * Fizz renderer, or `undefined` to leave it to the normal resolution.
 *
 * `fizzBuild` names the build a bare `react-dom/server` or `react-dom/static`
 * loads (`node`, `edge`, ...); `resolvePackageJson` resolves a package's
 * `package.json` from an importer.
 */
async function resolveRscFizzRequest(
  id: string,
  importer: string | undefined,
  fizzBuild: (entry: ReactDomFizzEntry) => string,
  resolvePackageJson: ResolvePackageJson,
): Promise<string | undefined> {
  const stub = FIZZ_STUB_RE.exec(id);
  if (stub) {
    const entry = stub[1] as ReactDomFizzEntry;
    return existingFile(path.join(path.dirname(id), `${entry}.${stub[2] ?? fizzBuild(entry)}.js`));
  }

  const request = FIZZ_REQUEST_RE.exec(id);
  if (request) {
    const packageJson = await resolvePackageJson("react-dom", importer);
    if (!packageJson) return undefined;
    const entry = request[1] as ReactDomFizzEntry;
    return existingFile(
      path.join(path.dirname(packageJson), `${entry}.${request[2] ?? fizzBuild(entry)}.js`),
    );
  }

  if ((id === "react" || id === "react-dom") && importer) {
    if (!REACT_DOM_CLIENT_FILE_RE.test(toSlash(stripViteModuleQuery(importer)))) return undefined;
    const packageJson = await resolvePackageJson(id, importer);
    if (!packageJson) return undefined;
    return existingFile(path.join(path.dirname(packageJson), "index.js"));
  }

  return undefined;
}

function existingFile(file: string): string | undefined {
  return fs.existsSync(file) ? file : undefined;
}

/**
 * Resolves the Fizz entries in RSC builds. In dev, the RSC environment loads
 * CommonJS dependencies only through the dependency optimizer, which gets
 * {@link createRscFizzOptimizeDepsPlugin} instead.
 */
export function createRscFizzResolvePlugin(
  fizzBuild: (conditions: readonly string[], entry: ReactDomFizzEntry) => string,
): Plugin {
  return {
    name: "vinext:rsc-react-dom-server",
    apply: "build",
    enforce: "pre",
    resolveId: {
      filter: { id: RSC_FIZZ_RESOLVE_FILTER },
      async handler(id, importer, options) {
        if (this.environment?.name !== "rsc") return;
        const conditions = this.environment.config.resolve.conditions;
        return resolveRscFizzRequest(
          id,
          importer,
          (entry) => fizzBuild(conditions, entry),
          async (packageName, from) =>
            (
              await this.resolve(`${packageName}/package.json`, from, {
                ...options,
                skipSelf: true,
              })
            )?.id,
        );
      },
    },
  };
}

/**
 * The same resolution inside the RSC environment's dependency optimizer, a
 * separate Rolldown build without a Vite environment on its hook context.
 * `fizzBuild` reads the RSC environment's resolved conditions when called.
 */
export function createRscFizzOptimizeDepsPlugin(
  fizzBuild: (entry: ReactDomFizzEntry) => string,
): Plugin {
  return {
    name: "vinext:rsc-react-dom-server:optimize-deps",
    resolveId: {
      filter: { id: RSC_FIZZ_RESOLVE_FILTER },
      async handler(id, importer, options) {
        return resolveRscFizzRequest(
          id,
          importer,
          fizzBuild,
          async (packageName, from) =>
            (
              await this.resolve(`${packageName}/package.json`, from, {
                ...options,
                skipSelf: true,
              })
            )?.id,
        );
      },
    },
  };
}
