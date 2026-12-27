/**
 * React and its server renderer, as the Pages Router dev server uses them.
 *
 * `dev-server.ts` runs natively in the Vite plugin's Node process, so a bare
 * `react` import there resolves from vinext's own package scope. Pages, `_app`,
 * `_document` and vinext's shims load through the dev module runner instead,
 * where `resolve.dedupe` resolves `react` from the project root. When the two
 * scopes hold different physical React copies, rendering the page tree with
 * vinext's copy leaves the app's hooks without a dispatcher ("Invalid hook
 * call").
 *
 * Loading this module through the same runner makes the renderer and the
 * element factory the app's own React, whatever the install layout. Only this
 * wrapper is evaluated by the runner: `react` and `react-dom/server` stay
 * external in the dev SSR environment, so Node still loads those CommonJS
 * packages natively.
 */
import React from "react";
import { renderToReadableStream } from "react-dom/server";

export { React, renderToReadableStream };
