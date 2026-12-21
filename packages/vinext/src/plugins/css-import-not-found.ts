import type { Connect, Plugin } from "vite";
import { rewriteUnresolvedCssImportError } from "../utils/css-import-not-found.js";

/**
 * Reports an unresolvable stylesheet `@import` with Next's
 * `Module not found: Can't resolve '<specifier>'` message instead of Vite's
 * `[postcss] ENOENT` (see utils/css-import-not-found.ts). It only rewrites the
 * error once the build or request has already failed, so it changes no
 * outcome and costs nothing when stylesheets resolve.
 */
export function createCssImportNotFoundPlugin(): Plugin {
  return {
    name: "vinext:css-import-not-found",
    // Rolldown formats the build's errors after `buildEnd`, from the errors
    // it passes here.
    buildEnd(error) {
      if (!error) return;
      const errors: unknown = (error as { errors?: unknown }).errors;
      for (const item of Array.isArray(errors) ? errors : [error]) {
        rewriteUnresolvedCssImportError(item);
      }
    },
    configureServer: {
      // A post middleware sits after Vite's transform middleware and before
      // its error middleware, which logs the error and sends it to the
      // browser's error overlay. `order: "post"` installs it after the post
      // middlewares of the other plugins too, such as @vitejs/plugin-rsc's
      // App Router request handler: Connect only passes an error forward.
      order: "post",
      handler(server) {
        const rewriteError: Connect.ErrorHandleFunction = (error, _req, _res, next) => {
          rewriteUnresolvedCssImportError(error);
          next(error);
        };
        return () => {
          server.middlewares.use(rewriteError);
        };
      },
    },
  };
}
