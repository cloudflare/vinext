import type { Plugin } from "vite";

// The CSS Module files Next.js compiles: webpack's `regexCssModules`
// (`/\.module\.css$/`) and `regexSassModules` (`/\.module\.(scss|sass)$/`).
// Case-sensitive, like Vite's cssModuleRE, so an id Vite compiles as global CSS
// is left alone. Vite adds queries to the id (`?used`, `?direct`), so the
// extension may end the path or come before one.
const CSS_MODULE_ID_RE = /\.module\.(?:css|scss|sass)(?:$|\?)/;
// Query modes in which vite:css-post emits no stylesheet for the import: a
// string (`?inline`, `?raw`), a URL (`?url`), a worker, or the `?url`
// stylesheet's own build-only load (`?transform-only`). Those stay as Vite
// marks them.
const NON_STYLESHEET_QUERY_RE =
  /[?&](?:inline|raw|url|worker|sharedworker|transform-only|commonjs-proxy)\b/;

/**
 * Keeps the CSS of a CSS Module imported only for its side effects
 * (`import "./x.module.css";`) in production builds.
 *
 * Vite's `vite:css-post` transform marks a CSS Module's JS proxy
 * `moduleSideEffects: false` in builds, so Rolldown drops an import whose
 * class names nobody reads, and the module's CSS goes with it. Next.js keeps
 * that CSS: webpack sets `sideEffects: true` on every CSS Module rule
 * (packages/next/src/build/webpack/config/blocks/css/index.ts), and Turbopack
 * emits the same CSS. This post-order transform runs after `vite:css-post`
 * and gives the same modules the `"no-treeshake"` Vite gives plain CSS,
 * leaving their code as it is. `true` is not enough: Rolldown then keeps the
 * module but, with none of its class-name exports used, leaves it out of the
 * chunk's `modules`, where `vite:css-post` collects each chunk's CSS.
 */
export function createCssModuleSideEffectsPlugin(): Plugin {
  return {
    name: "vinext:css-module-side-effects",
    apply: "build",
    enforce: "post",
    transform: {
      filter: { id: { include: CSS_MODULE_ID_RE, exclude: NON_STYLESHEET_QUERY_RE } },
      handler(code) {
        return { code, map: null, moduleSideEffects: "no-treeshake" as const };
      },
    },
  };
}
