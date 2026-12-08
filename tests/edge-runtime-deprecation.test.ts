/**
 * Ported from Next.js: test/e2e/edge-runtime-deprecated/edge-runtime-deprecated.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/edge-runtime-deprecated/edge-runtime-deprecated.test.ts
 *
 * Next.js warns once, while it reads a route's static info, that the Edge
 * Runtime is deprecated (packages/next/src/build/warn-about-edge-runtime.ts).
 */
import { describe, expect, it, vi } from "vite-plus/test";
import {
  createEdgeRuntimeDeprecationPlugin,
  EDGE_RUNTIME_DEPRECATION_WARNING,
  type RouteConfigKind,
} from "../packages/vinext/src/plugins/edge-runtime-deprecation.js";

type Handler = (this: unknown, code: string, id: string) => null;

function setup(kinds: Record<string, RouteConfigKind>) {
  const plugin = createEdgeRuntimeDeprecationPlugin((file) => kinds[file] ?? null);
  const warn = vi.fn();
  const context = { environment: { logger: { warn } } };
  const handler = (plugin.transform as { handler: Handler }).handler;
  return {
    warn,
    transform: (code: string, id: string) => handler.call(context, code, id),
  };
}

describe("edge runtime deprecation warning", () => {
  it("warns once for routes that declare the edge runtime", () => {
    const { warn, transform } = setup({
      "/app/app/edge-route/route.ts": "app",
      "/app/app/other/page.tsx": "app",
      "/app/pages/api/edge.js": "pages",
    });

    // The fixture's app/edge-route/route.ts.
    transform(
      `export const runtime = 'edge'\n\nexport function GET() {\n  return new Response('edge route')\n}\n`,
      "/app/app/edge-route/route.ts",
    );
    transform(`export const runtime = "experimental-edge"`, "/app/app/other/page.tsx");
    transform(`export const config = { runtime: "edge" }`, "/app/pages/api/edge.js");

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(EDGE_RUNTIME_DEPRECATION_WARNING);
    expect(EDGE_RUNTIME_DEPRECATION_WARNING).toContain(
      'The Edge Runtime is deprecated. You can use the "nodejs" runtime instead.',
    );
  });

  it("reads config.runtime only where Next.js does", () => {
    const { warn, transform } = setup({ "/app/app/page.tsx": "app" });

    // App Router segments read `export const runtime`, not `config`.
    transform(`export const config = { runtime: "edge" }`, "/app/app/page.tsx");
    expect(warn).not.toHaveBeenCalled();
  });

  it("stays quiet for Node.js routes and modules that are not routes", () => {
    const { warn, transform } = setup({
      "/app/app/page.tsx": "app",
      "/app/middleware.ts": "pages",
    });

    transform(`export const runtime = "nodejs"\nconst label = "edge"`, "/app/app/page.tsx");
    transform(`export const runtime = "edge"`, "/app/lib/helper.ts");
    // Middleware without a declared runtime, as in Next.js.
    transform(`export function middleware() { return "edge" }`, "/app/middleware.ts");
    expect(warn).not.toHaveBeenCalled();
  });
});
