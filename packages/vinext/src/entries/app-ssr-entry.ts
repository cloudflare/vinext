import { resolveRuntimeEntryModule } from "./runtime-entry-module.js";
import { SSR_REACT_DOM_SERVER_EXPORT } from "../plugins/rsc-react-dom-server.js";

/**
 * Generate the virtual SSR entry module.
 *
 * This runs in the `ssr` Vite environment. It receives an RSC stream,
 * deserializes it to a React tree, and renders to HTML.
 *
 * When `hasPagesDir` is true (hybrid App + Pages Router project), the SSR
 * entry also re-exports selected Pages server entry hooks from
 * `virtual:vinext-server-entry` so the RSC bundle can access Pages Router
 * route metadata and fallback dispatchers via `import("./ssr/index.js")`.
 *
 * `nitroPublicFilesEntry` wraps the default export for Nitro, so a public file
 * the router resolves is served by Nitro's static handler.
 *
 * `nitroPrerenderSeedEntry` wraps it so the memory cache holds the build's
 * prerendered routes before Nitro's first request, as `vinext start` seeds it
 * at startup (server/nitro-prerender-seed.ts).
 */
export function generateSsrEntry(
  hasPagesDir = false,
  nitroPublicFilesEntry: string | null = null,
  nitroPrerenderSeedEntry: string | null = null,
): string {
  const entryPath = resolveRuntimeEntryModule("app-ssr-entry");
  // The default export Nitro dispatches requests to, wrapped from the inside out.
  let defaultExport = "ssrEntry";
  if (nitroPublicFilesEntry) {
    // The image endpoint reads the RSC entry's image and asset config.
    defaultExport = `withNitroPublicFiles(${defaultExport}, () => import.meta.viteRsc.loadModule("rsc", "index"))`;
  }
  if (nitroPrerenderSeedEntry) {
    // The RSC entry seeds with its own cache keys, as prod-server.ts calls it.
    defaultExport = `withNitroPrerenderSeed(${defaultExport}, async (serverDir) => (await import.meta.viteRsc.loadModule("rsc", "index")).seedMemoryCacheFromPrerender(serverDir))`;
  }

  return `
export * from ${JSON.stringify(entryPath)};
// The Fizz build route handlers and server components reach through
// \`react-dom/server*\` (plugins/rsc-react-dom-server.ts): it renders here,
// with the client React the SSR environment loads. The condition-resolved
// entry is the server's own Fizz build, the one its HTML renders with: Node's
// on Node, the edge build on workerd. Next.js's alias picks the same by
// runtime (build/webpack/alias/react-dom-server.js). Imported on first use, so
// an app that never renders with it doesn't load it.
export const ${SSR_REACT_DOM_SERVER_EXPORT} = () => import("react-dom/server");
${
  defaultExport !== "ssrEntry"
    ? `
import ssrEntry from ${JSON.stringify(entryPath)};
${nitroPublicFilesEntry ? `import { withNitroPublicFiles } from ${JSON.stringify(nitroPublicFilesEntry)};` : ""}
${nitroPrerenderSeedEntry ? `import { withNitroPrerenderSeed } from ${JSON.stringify(nitroPrerenderSeedEntry)};` : ""}
export default ${defaultExport};
`
    : `export { default } from ${JSON.stringify(entryPath)};`
}
${
  hasPagesDir
    ? `
export {
  __ensureInstrumentation,
  __pagesBuildInfo,
  getRuntimePageDataKind,
  handleApiRoute,
  matchApiRoute,
  matchPageRoute,
  pageRoutes,
  renderPage,
} from "virtual:vinext-server-entry";
`
    : ""
}`;
}
