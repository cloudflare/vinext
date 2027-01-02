import { resolveRuntimeEntryModule } from "./runtime-entry-module.js";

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
 * the router resolves is served by Nitro's static handler and the image
 * endpoint serves the image.
 */
export function generateSsrEntry(
  hasPagesDir = false,
  nitroPublicFilesEntry: string | null = null,
): string {
  const entryPath = resolveRuntimeEntryModule("app-ssr-entry");

  return `
export * from ${JSON.stringify(entryPath)};
${
  nitroPublicFilesEntry
    ? `
import ssrEntry from ${JSON.stringify(entryPath)};
import { withNitroPublicFiles } from ${JSON.stringify(nitroPublicFilesEntry)};
// The image endpoint reads the RSC entry's image config, and registers the
// configured image optimizer.
export default withNitroPublicFiles(ssrEntry, async () => {
  const [config, { registerConfiguredImageOptimizer }] = await Promise.all([
    import.meta.viteRsc.loadModule("rsc", "index"),
    import("virtual:vinext-image-adapters"),
  ]);
  return { config, registerConfiguredImageOptimizer };
});
`
    : `export { default } from ${JSON.stringify(entryPath)};`
}
${
  hasPagesDir
    ? `
export {
  __ensureInstrumentation,
  getPagesAppComponent,
  getPagesErrorPageRoute,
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
