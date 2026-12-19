// Fetch-router libraries (oRPC's BodyLimitPlugin, Hono adapters, ...) re-wrap
// the incoming request with `new Request(request, init)`.
export async function POST(request: Request) {
  const rewrapped = new Request(request, { body: request.body, duplex: "half" } as RequestInit);
  return Response.json({
    url: rewrapped.url,
    method: rewrapped.method,
    body: await rewrapped.text(),
  });
}
