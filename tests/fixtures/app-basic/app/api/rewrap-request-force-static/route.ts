// Same as ../rewrap-request, for a route handler with `dynamic = "force-static"`.
// Its request is rebuilt without request data, so a copy of it has none either.
export const dynamic = "force-static";

export async function POST(request: Request) {
  const rewrapped = new Request(request);
  return Response.json({
    url: rewrapped.url,
    method: rewrapped.method,
    body: await rewrapped.text(),
    header: request.headers.get("x-test"),
  });
}
