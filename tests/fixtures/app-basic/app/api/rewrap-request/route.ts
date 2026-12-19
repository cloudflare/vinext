// Fetch-handler libraries (oRPC's BodyLimitPlugin, Hono adapters, ...) re-wrap
// the incoming request with `new Request(request, init)`. Next.js allows this
// on the edge runtime and on Node.js 20/22 (vercel/next.js#101334 fixes Node 24).
export async function POST(request: Request) {
  const rewrapped = new Request(request, { body: request.body, duplex: "half" } as RequestInit);
  return Response.json({
    url: rewrapped.url,
    method: rewrapped.method,
    body: await rewrapped.text(),
  });
}
