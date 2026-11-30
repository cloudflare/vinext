import type { Plugin } from "vite";

/**
 * `react-dom/server` in the React Server environment, as Next.js resolves it.
 *
 * Route handlers, server components and the libraries they import run in the
 * RSC environment under the `react-server` condition, where react-dom's
 * exports map gives `react-dom/server*` a stub that throws "react-dom/server is
 * not supported in React Server Components". A route handler rendering an
 * email with `@react-email/render` (which imports `react-dom/server.edge`)
 * failed with it (#882, #1237). Fizz can't run there either: React's
 * react-server build exposes server internals, and react-dom's server build
 * reads the client ones (`ReactSharedInternals` is undefined).
 *
 * Next.js keeps route handlers in its RSC layer and aliases the explicit
 * entries to React's Fizz build there (build/create-compiler-aliases.ts,
 * build/webpack/alias/react-dom-server.js), exposing the streaming APIs and
 * making `renderToString`/`renderToStaticMarkup` throw. vinext does the same
 * with the Fizz build the SSR environment already loads with the client
 * React: the explicit entries resolve to a module whose streaming APIs call
 * into the SSR environment (`import.meta.viteRsc.loadModule`). The route
 * handler stays in the RSC environment, so `"use server"` functions it calls
 * keep working (#1246).
 *
 * Which specifiers do what follows Next.js's ssr-in-rsc test
 * (test/development/app-dir/ssr-in-rsc):
 * - `react-dom/server.edge` and `react-dom/server.browser`, in app or library
 *   code: Fizz's streaming APIs.
 * - `react-dom/server` in a library (e.g. `@react-email/render`): the same,
 *   as its edge condition picks `server.edge` there.
 * - `react-dom/server` in app code: a build error with Next.js's message.
 * - `react-dom/server.node`: left to react-dom's exports map, which throws.
 */

export const RSC_REACT_DOM_SERVER_ID = "virtual:vinext-rsc-react-dom-server";
const RESOLVED_RSC_REACT_DOM_SERVER_ID = "\0" + RSC_REACT_DOM_SERVER_ID;

/** The SSR entry's export that imports the SSR environment's `react-dom/server.edge`. */
export const SSR_REACT_DOM_SERVER_EXPORT = "__vinextReactDomServerEdge";

// The error Next.js's server-graph transform raises for `react-dom/server` in
// app code: crates/next-custom-transforms/src/transforms/react_server_components.rs
export const REACT_DOM_SERVER_IN_RSC_MESSAGE =
  "You're importing a component that imports react-dom/server. To fix it, render or return the content directly as a Server Component instead for perf and security.\nLearn more: https://nextjs.org/docs/app/building-your-application/rendering";

const SPECIFIER_RE = /^react-dom\/server(?:\.edge|\.browser)?$/;

function isLibraryImporter(importer: string | undefined): boolean {
  return importer !== undefined && /[\\/]node_modules[\\/]/.test(importer);
}

/**
 * The module the RSC environment loads for the explicit entries. The
 * streaming APIs are async, so loading the SSR environment on first call
 * keeps the module synchronous to import, as React's own entry is.
 */
export function generateRscReactDomServerModule(): string {
  return `import { version } from "react-dom";

let fizz;
function loadFizz() {
  // One expression: plugin-rsc finds \`import.meta.viteRsc.loadModule\` by its text.
  fizz ??= import.meta.viteRsc.loadModule("ssr", "index").then((entry) =>
    entry[${JSON.stringify(SSR_REACT_DOM_SERVER_EXPORT)}](),
  );
  return fizz;
}

export async function renderToReadableStream(...args) {
  return (await loadFizz()).renderToReadableStream(...args);
}

export async function resume(...args) {
  return (await loadFizz()).resume(...args);
}

// Next.js makes the synchronous APIs throw in its server layer
// (build/webpack/alias/react-dom-server.js): they can't run a server render
// without blocking, and the streaming APIs cover the same output.
function legacyApi(name) {
  return function () {
    throw new Error(
      "react-dom/server's " +
        name +
        " is not available in React Server Components (route handlers and server components). Use renderToReadableStream, as Next.js does.",
    );
  };
}

export const renderToString = legacyApi("renderToString");
export const renderToStaticMarkup = legacyApi("renderToStaticMarkup");
export { version };

export default {
  renderToReadableStream,
  renderToStaticMarkup,
  renderToString,
  resume,
  version,
};
`;
}

export function createRscReactDomServerPlugin(
  options: {
    /**
     * Only the App Router has a React Server environment. A Pages Router
     * build on Workers names its server environment `rsc` too (the Cloudflare
     * plugin's default), and its renderer imports react-dom/server itself.
     */
    isAppRouterEnabled?: () => boolean;
  } = {},
): Plugin {
  const isAppRouterEnabled = options.isAppRouterEnabled ?? (() => true);
  return {
    name: "vinext:rsc-react-dom-server",
    enforce: "pre",
    resolveId: {
      filter: { id: SPECIFIER_RE },
      handler(id, importer) {
        if (this.environment?.name !== "rsc" || !SPECIFIER_RE.test(id)) return;
        if (!isAppRouterEnabled()) return;
        if (id === "react-dom/server" && !isLibraryImporter(importer)) {
          this.error(REACT_DOM_SERVER_IN_RSC_MESSAGE);
        }
        return RESOLVED_RSC_REACT_DOM_SERVER_ID;
      },
    },
    load: {
      filter: { id: /^\0virtual:vinext-rsc-react-dom-server$/ },
      handler(id) {
        if (id !== RESOLVED_RSC_REACT_DOM_SERVER_ID) return;
        return generateRscReactDomServerModule();
      },
    },
  };
}
