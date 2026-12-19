// Same as ../rewrap-request, for a route handler with `dynamic = "force-dynamic"`.
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const rewrapped = new Request(request, { body: request.body, duplex: "half" } as RequestInit);
  return Response.json({
    url: rewrapped.url,
    method: rewrapped.method,
    body: await rewrapped.text(),
  });
}
