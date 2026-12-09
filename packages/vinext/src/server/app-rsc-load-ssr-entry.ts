/// <reference types="@vitejs/plugin-rsc/types" />

/**
 * The RSC environment's import of the SSR entry, outside the generated RSC
 * entry. @vitejs/plugin-rsc rewrites each module that calls
 * `import.meta.viteRsc.loadModule`: it tokenizes the whole module to find the
 * calls and returns a high-resolution sourcemap of it. The RSC entry is
 * generated from every route of the app, so in a large app that rewrite of the
 * entry took a good part of the build; here it covers these few lines.
 */
export function loadSsrEntry<T = unknown>(): Promise<T> {
  return import.meta.viteRsc.loadModule<T>("ssr", "index");
}
