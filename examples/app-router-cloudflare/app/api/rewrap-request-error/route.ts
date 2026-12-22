// Same as ../rewrap-request, for a route handler with `dynamic = "error"`:
// copying the request works and keeps its URL, method and body.
export const dynamic = "error";

export async function POST(request: Request) {
  const rewrapped = new Request(request);
  return Response.json({
    url: rewrapped.url,
    method: rewrapped.method,
    body: await rewrapped.text(),
  });
}
