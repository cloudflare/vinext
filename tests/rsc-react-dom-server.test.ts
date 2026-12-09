import { describe, expect, it, vi } from "vite-plus/test";
import {
  createRscReactDomServerPlugin,
  generateRscReactDomServerModule,
  REACT_DOM_SERVER_IN_RSC_MESSAGE,
  RSC_REACT_DOM_SERVER_ID,
} from "../packages/vinext/src/plugins/rsc-react-dom-server.js";
import { generateSsrEntry } from "../packages/vinext/src/entries/app-ssr-entry.js";

// Which react-dom/server specifiers work in the React Server environment
// follows Next.js's ssr-in-rsc test:
// https://github.com/vercel/next.js/blob/canary/test/development/app-dir/ssr-in-rsc/ssr-in-rsc.test.ts
function resolve(id: string, importer: string | undefined, environmentName = "rsc") {
  const plugin = createRscReactDomServerPlugin();
  const hook = plugin.resolveId as { handler: (...args: unknown[]) => unknown };
  const error = vi.fn((message: string) => {
    throw new Error(message);
  });
  const context = { environment: { name: environmentName }, error };
  return () => hook.handler.call(context, id, importer, {});
}

const APP_IMPORTER = "/project/app/api/email/route.tsx";
const LIBRARY_IMPORTER = "/project/node_modules/@react-email/render/dist/index.mjs";

describe("vinext:rsc-react-dom-server", () => {
  it("serves react-dom/server.edge and .browser from Fizz in app and library code", () => {
    for (const id of ["react-dom/server.edge", "react-dom/server.browser"]) {
      for (const importer of [APP_IMPORTER, LIBRARY_IMPORTER]) {
        expect(resolve(id, importer)()).toBe(`\0${RSC_REACT_DOM_SERVER_ID}`);
      }
    }
  });

  it("serves a library's bare react-dom/server, as its edge condition picks server.edge", () => {
    expect(resolve("react-dom/server", LIBRARY_IMPORTER)()).toBe(`\0${RSC_REACT_DOM_SERVER_ID}`);
  });

  it("rejects a bare react-dom/server in app code with Next.js's message", () => {
    expect(resolve("react-dom/server", APP_IMPORTER)).toThrow(REACT_DOM_SERVER_IN_RSC_MESSAGE);
  });

  // A Pages Router build on Workers runs its renderer in an environment the
  // Cloudflare plugin names `rsc`, with no React Server environment at all.
  it("leaves a Pages Router build's `rsc` environment alone", () => {
    const plugin = createRscReactDomServerPlugin({ isAppRouterEnabled: () => false });
    const hook = plugin.resolveId as { handler: (...args: unknown[]) => unknown };
    const context = { environment: { name: "rsc" }, error: vi.fn() };
    expect(hook.handler.call(context, "react-dom/server", APP_IMPORTER, {})).toBeUndefined();
    expect(hook.handler.call(context, "react-dom/server.edge", APP_IMPORTER, {})).toBeUndefined();
    expect(context.error).not.toHaveBeenCalled();
  });

  it("leaves react-dom/server.node and other environments to react-dom's exports map", () => {
    expect(resolve("react-dom/server.node", APP_IMPORTER)()).toBeUndefined();
    expect(resolve("react-dom/server.edge", APP_IMPORTER, "ssr")()).toBeUndefined();
    expect(resolve("react-dom/server", APP_IMPORTER, "client")()).toBeUndefined();
  });

  it("calls into the SSR environment's Fizz build and keeps the synchronous APIs throwing", () => {
    const code = generateRscReactDomServerModule();
    // plugin-rsc finds the call by its exact text.
    expect(code).toContain('import.meta.viteRsc.loadModule("ssr", "index")');
    expect(code).toContain("export async function renderToReadableStream");
    expect(code).toContain('export const renderToString = legacyApi("renderToString")');
    // The server's own Fizz build, condition-resolved (server.node on Node).
    expect(generateSsrEntry()).toContain(
      'export const __vinextReactDomServer = () => import("react-dom/server");',
    );
    expect(generateSsrEntry()).not.toContain("react-dom/server.edge");
  });
});
