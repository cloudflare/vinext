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
 */
export function generateSsrEntry(
  hasPagesDir = false,
  nitroPublicFilesEntry: string | null = null,
): string {
  const entryPath = resolveRuntimeEntryModule("app-ssr-entry");

  return `
export * from ${JSON.stringify(entryPath)};
// The Fizz build route handlers and server components reach through
// \`react-dom/server.edge\` (plugins/rsc-react-dom-server.ts): it renders here,
// with the client React the SSR environment loads. Imported on first use, so
// an app that never renders with it doesn't load it.
export const ${SSR_REACT_DOM_SERVER_EXPORT} = () => import("react-dom/server.edge");
${
  nitroPublicFilesEntry
    ? `
import ssrEntry from ${JSON.stringify(entryPath)};
import { withNitroPublicFiles } from ${JSON.stringify(nitroPublicFilesEntry)};
// The image endpoint reads the RSC entry's image and asset config.
export default withNitroPublicFiles(ssrEntry, () => import.meta.viteRsc.loadModule("rsc", "index"));
`
    : `export { default } from ${JSON.stringify(entryPath)};`
}
${
  hasPagesDir
    ? `
export {
  __ensureInstrumentation,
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
