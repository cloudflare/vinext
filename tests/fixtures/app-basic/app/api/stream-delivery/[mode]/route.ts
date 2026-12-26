// Ported from Next.js:
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-route-response-delivery/app/api/stream/route.ts
// The mode is a route param rather than a query value, so the handler never
// reads the request and the response reaches the server as it was returned.
export async function GET(_request: Request, { params }: { params: Promise<{ mode: string }> }) {
  const { mode } = await params;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (mode === "empty") controller.close();
    },
    pull() {
      if (mode === "first-chunk-error") throw new Error("first-chunk-stream-error");
    },
  });
  const response = new Response(stream, { headers: { "content-type": "text/plain" } });
  if (mode === "locked") stream.getReader();
  return response;
}
