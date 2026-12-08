import type { Plugin } from "vite";
import { stripViteModuleQuery } from "../utils/path.js";
import { SCRIPT_MODULE_ID_RE } from "./ast-utils.js";
import { readDeclaredRuntime } from "./edge-runtime-conditions.js";

/** Next.js's wording, from packages/next/src/build/warn-about-edge-runtime.ts. */
export const EDGE_RUNTIME_DEPRECATION_WARNING =
  'The Edge Runtime is deprecated. You can use the "nodejs" runtime instead. Learn more: https://nextjs.org/docs/messages/edge-runtime-deprecated';

/**
 * Which static info Next.js reads for a module: an App Router segment's
 * (`export const runtime`), a Pages Router page's or the middleware's (a bare
 * `runtime` export, else `config.runtime`), or none.
 */
export type RouteConfigKind = "app" | "pages" | null;

/** A quoted `edge` or `experimental-edge`: what a runtime config must contain. */
const EDGE_RUNTIME_VALUE_RE = /["'`](?:experimental-)?edge["'`]/;

/**
 * Warns once that the Edge Runtime is deprecated when a route declares it, as
 * Next.js does while it reads a route's static info in `next build` and when
 * `next dev` compiles the route (`getAppPageStaticInfo` and
 * `getPagesPageStaticInfo` in packages/next/src/build/analysis/
 * get-page-static-info.ts call `warnAboutEdgeRuntime`, a `Log.warnOnce`).
 * Only a declared runtime counts: middleware without `config.runtime` stays
 * quiet, as in Next.js.
 *
 * vinext reads each route module as the server environments load it, so the
 * build warns while it compiles the route, and dev the first time the route
 * is requested. The warning is once per plugin instance: a build compiles a
 * route in several environments.
 */
export function createEdgeRuntimeDeprecationPlugin(
  getRouteConfigKind: (filePath: string) => RouteConfigKind,
): Plugin {
  let warned = false;
  return {
    name: "vinext:edge-runtime-deprecation",
    // Read the module as written, before a client-reference or TypeScript
    // transform rewrites its exports.
    enforce: "pre",
    transform: {
      filter: { id: SCRIPT_MODULE_ID_RE, code: EDGE_RUNTIME_VALUE_RE },
      handler(code, id) {
        if (warned) return null;
        const filePath = stripViteModuleQuery(id);
        const kind = getRouteConfigKind(filePath);
        if (kind === null) return null;
        if (readDeclaredRuntime(code, filePath, kind === "pages") !== "edge") return null;
        warned = true;
        this.environment.logger.warn(EDGE_RUNTIME_DEPRECATION_WARNING);
        return null;
      },
    },
  };
}
