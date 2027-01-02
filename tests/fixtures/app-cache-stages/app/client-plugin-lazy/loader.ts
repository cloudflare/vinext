// tests/ssr-work-unit-io.test.ts registers a plugin after vinext whose post
// transform replaces this module with `() => import("./widget")`, as a plugin
// that generates a Client Component writes its own lazy imports.
export function loadWidget(): Promise<{ default: () => null }> {
  throw new Error("client-plugin-lazy/loader.ts is written by the test's plugin");
}
