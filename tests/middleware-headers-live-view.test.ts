import { describe, expect, it } from "vite-plus/test";
import { executeMiddleware } from "../packages/vinext/src/server/middleware-runtime.js";
import {
  headers,
  headersContextFromRequest,
  runWithHeadersContext,
} from "../packages/vinext/src/shims/headers.js";
import { NextResponse, type NextRequest } from "../packages/vinext/src/shims/server.js";

// Ported from Next.js: test/e2e/app-dir/proxy-headers-live-view/
// https://github.com/vercel/next.js/tree/v16.4.6/test/e2e/app-dir/proxy-headers-live-view
// https://github.com/cloudflare/vinext/issues/2908
describe("headers() inside middleware", () => {
  const ADDED_HEADER = "x-added-during-proxy";
  const INTERNAL_HEADER = "x-nextjs-request-id";

  async function probe(request: NextRequest): Promise<Response> {
    const firstView = await headers();
    const valueBeforeMutation = firstView.get(ADDED_HEADER);

    request.headers.set(ADDED_HEADER, "set-during-proxy");
    request.headers.set(INTERNAL_HEADER, "set-during-proxy");

    const secondView = await headers();

    return NextResponse.json({
      valueBeforeMutation,
      valueOnRequest: request.headers.get(ADDED_HEADER),
      valueOnFirstView: firstView.get(ADDED_HEADER),
      valueOnSecondView: secondView.get(ADDED_HEADER),
      sameView: firstView === secondView,
      internalHeaderOnRequest: request.headers.get(INTERNAL_HEADER),
      internalHeaderOnView: secondView.get(INTERNAL_HEADER),
      internalHeaderIsIterated: [...secondView.keys()].includes(INTERNAL_HEADER),
    });
  }

  it("observes writes to NextRequest.headers", async () => {
    const request = new Request("http://localhost:3000/probe");
    const context = headersContextFromRequest(request);

    const result = await runWithHeadersContext(context, () =>
      executeMiddleware({
        isProxy: true,
        module: { proxy: probe },
        request,
      }),
    );

    expect(result.continue).toBe(false);
    await expect(result.response?.json()).resolves.toEqual({
      valueBeforeMutation: null,
      valueOnRequest: "set-during-proxy",
      valueOnFirstView: "set-during-proxy",
      valueOnSecondView: "set-during-proxy",
      sameView: true,
      // Internal headers stay on the request for framework plumbing, and stay
      // hidden from userland `headers()`, even when written after the first
      // `headers()` call.
      internalHeaderOnRequest: "set-during-proxy",
      internalHeaderOnView: null,
      internalHeaderIsIterated: false,
    });
  });

  it("leaves the request context's own headers alone after middleware", async () => {
    const request = new Request("http://localhost:3000/probe");
    const context = headersContextFromRequest(request);

    await runWithHeadersContext(context, async () => {
      await executeMiddleware({ isProxy: true, module: { proxy: probe }, request });
      // A write to request.headers reaches the render only through
      // NextResponse.next({ request: { headers } }).
      expect((await headers()).get(ADDED_HEADER)).toBeNull();
      expect(context.headers.get(ADDED_HEADER)).toBeNull();
    });
  });
});
