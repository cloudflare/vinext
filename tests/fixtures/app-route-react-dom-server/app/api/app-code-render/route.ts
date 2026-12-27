// App code that imports react-dom's Fizz entries in a route handler. The bare
// react-dom/server and react-dom/static keep react-dom's react-server stubs,
// which throw: only dependencies (under node_modules) get React's Fizz build
// for them, and Next.js fails the build for app code that imports
// react-dom/server in a server file. The explicit edge and browser builds
// load and render, as in Next.js (test/development/app-dir/ssr-in-rsc).
import { createElement } from "react";

export const dynamic = "force-dynamic";

const element = createElement("p", null, "Hello App");

async function attempt(load: () => Promise<string>): Promise<string> {
  try {
    return await load();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function renderWith(build: typeof import("react-dom/server.edge")): Promise<string> {
  const stream = await build.renderToReadableStream(element);
  await stream.allReady;
  return new Response(stream).text();
}

async function prerenderWith(build: typeof import("react-dom/static.edge")): Promise<string> {
  const { prelude } = await build.prerender(element);
  return new Response(prelude).text();
}

export async function GET() {
  return Response.json([
    await attempt(async () => (await import("react-dom/server"), "loaded")),
    await attempt(async () => (await import("react-dom/static"), "loaded")),
    await attempt(async () => renderWith(await import("react-dom/server.edge"))),
    await attempt(async () => renderWith(await import("react-dom/server.browser"))),
    await attempt(async () => prerenderWith(await import("react-dom/static.edge"))),
    await attempt(async () => prerenderWith(await import("react-dom/static.browser"))),
  ]);
}
