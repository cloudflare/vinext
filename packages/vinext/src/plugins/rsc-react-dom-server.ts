import fs from "node:fs";
import path from "pathslash";
import type { Plugin } from "vite";
import { stripViteModuleQuery } from "../utils/path.js";
import { isUnknownRecord } from "../utils/record.js";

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
 *
 * Only dependencies get the bare `react-dom/server` and `react-dom/static`.
 * Next.js fails the build when app code imports `react-dom/server` in a server
 * file, and skips that check for files under `node_modules`
 * (crates/next-custom-transforms/src/transforms/react_server_components.rs,
 * `invalid_server_imports` and `is_from_node_modules`). vinext has no such
 * build error, so app code keeps react-dom's `react-server` stubs for the bare
 * entries, which throw when loaded. The explicit `.edge` and `.browser`
 * builds load for app code too, as Next.js's tests check
 * (test/development/app-dir/ssr-in-rsc/ssr-in-rsc-edge.test.ts and
 * ssr-in-rsc.test.ts).
 */

type ReactDomFizzEntry = "server" | "static";

/**
 * Requests for react-dom's Fizz entries, bare or with an explicit `.edge` or
 * `.browser` build: the ones Next.js aliases in its React Server layer. It
 * leaves `.node` and `.bun` to react-dom's `react-server` stubs, which throw
 * (create-compiler-aliases.ts, next_import_map.rs, and
 * test/development/app-dir/ssr-in-rsc/ssr-in-rsc-node.test.ts).
 */
const FIZZ_REQUEST_RE = /^react-dom\/(server|static)(?:\.(edge|browser))?$/;

/**
 * The `react-server` stubs those requests resolve to, by file name. The
 * dependency optimizer resolves its `include` entries before its Rolldown
 * plugins run, so there the entry arrives as the stub's path.
 */
const FIZZ_STUB_RE = /[\\/](server|static)\.react-server\.js$/;

/**
 * Files of react-dom's client builds, the Fizz entries among them, relative to
 * the package's root: its entries sit at the root and its builds in `cjs/`.
 */
const REACT_DOM_CLIENT_FILE_RE = /^(?:cjs\/)?(?![^/]*react-server)[^/]+$/;

/**
 * Whether `importer` is a dependency's file, by the test Next.js uses
 * (`is_from_node_modules` in react_server_components.rs).
 */
function isDependencyFile(importer: string | undefined): boolean {
  return importer !== undefined && /node_modules[\\/]/.test(importer);
}

/** Matches every request {@link resolveRscFizzRequest} may redirect. */
const RSC_FIZZ_RESOLVE_FILTER = new RegExp(
  `^react(?:-dom)?$|${FIZZ_REQUEST_RE.source}|${FIZZ_STUB_RE.source}`,
);

type ResolvePackageJson = (
  packageName: "react" | "react-dom",
  importer: string | undefined,
) => Promise<string | undefined>;

/**
 * The root of the react-dom package `file` belongs to, or `undefined` when it
 * is not one of react-dom's files. The package is recognized by its
 * `package.json` rather than by a `node_modules/react-dom` path, which a
 * linked package realpathed to its own directory does not have.
 */
type ReactDomRootOf = (file: string) => string | undefined;

function createReactDomRootOf(): ReactDomRootOf {
  const isRoot = new Map<string, boolean>();
  const isReactDomRoot = (dir: string): boolean => {
    let result = isRoot.get(dir);
    if (result === undefined) {
      try {
        const pkg: unknown = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
        result = isUnknownRecord(pkg) && pkg.name === "react-dom";
      } catch {
        result = false;
      }
      isRoot.set(dir, result);
    }
    return result;
  };
  return (file) => {
    const dir = path.dirname(file);
    if (isReactDomRoot(dir)) return dir;
    const parent = path.dirname(dir);
    return path.basename(dir) === "cjs" && isReactDomRoot(parent) ? parent : undefined;
  };
}

/**
 * Where a request in the RSC environment resolves when it belongs to React's
 * Fizz renderer, or `undefined` to leave it to the normal resolution. A bare
 * Fizz entry requested by app code is left to it, which gives the stub.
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
  reactDomRootOf: ReactDomRootOf,
): Promise<string | undefined> {
  const stub = FIZZ_STUB_RE.exec(id);
  if (stub) {
    const file = stripViteModuleQuery(id);
    const root = reactDomRootOf(file);
    if (root !== path.dirname(file)) return undefined;
    const entry = stub[1] as ReactDomFizzEntry;
    return existingFile(path.join(root, `${entry}.${fizzBuild(entry)}.js`));
  }

  const request = FIZZ_REQUEST_RE.exec(id);
  if (request) {
    if (!request[2] && !isDependencyFile(importer)) return undefined;
    const packageJson = await resolvePackageJson("react-dom", importer);
    if (!packageJson) return undefined;
    const entry = request[1] as ReactDomFizzEntry;
    return existingFile(
      path.join(path.dirname(packageJson), `${entry}.${request[2] ?? fizzBuild(entry)}.js`),
    );
  }

  if ((id === "react" || id === "react-dom") && importer) {
    const file = stripViteModuleQuery(importer);
    const root = reactDomRootOf(file);
    if (!root || !REACT_DOM_CLIENT_FILE_RE.test(path.relative(root, file))) return undefined;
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
  const reactDomRootOf = createReactDomRootOf();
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
          reactDomRootOf,
        );
      },
    },
  };
}

/**
 * Fizz requests in RSC dev, where the dependency optimizer pre-bundles the
 * bare entries with the real build, and Vite resolves a bare entry to that
 * pre-bundle whoever imports it.
 *
 * - Explicit `.edge` and `.browser` requests load the bare entry's
 *   pre-bundled build. The optimizer resolves its `include` entries
 *   without vinext's plugins and every spelling to the same `react-server`
 *   stub, so it cannot keep the build a spelling names; the Node build exports
 *   everything the edge and browser builds do, and Workers dev already uses
 *   the edge build.
 * - App code's bare requests load react-dom's `react-server` stub, as in
 *   builds.
 */
export function createRscFizzDevPlugin(): Plugin {
  return {
    name: "vinext:rsc-react-dom-server:dev",
    apply: "serve",
    enforce: "pre",
    resolveId: {
      filter: { id: FIZZ_REQUEST_RE },
      async handler(id, importer, options) {
        if (this.environment?.name !== "rsc") return;
        const [, entry, build] = FIZZ_REQUEST_RE.exec(id)!;
        if (build) {
          return this.resolve(`react-dom/${entry}`, importer, { ...options, skipSelf: true });
        }
        if (isDependencyFile(importer)) return;
        const packageJson = await this.resolve("react-dom/package.json", importer, {
          ...options,
          skipSelf: true,
        });
        if (!packageJson) return;
        return existingFile(path.join(path.dirname(packageJson.id), `${entry}.react-server.js`));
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
  const reactDomRootOf = createReactDomRootOf();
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
          reactDomRootOf,
        );
      },
    },
  };
}
