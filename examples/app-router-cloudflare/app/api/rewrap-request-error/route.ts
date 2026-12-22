// Same as ../rewrap-request, for a route handler with `dynamic = "error"`.
// Reading request data throws, but copying the request does not.
export const dynamic = "error";

export async function POST(request: Request) {
  const rewrapped = new Request(request);
  let error: string | null = null;
  try {
    request.headers.get("x-test");
  } catch (err) {
    error = (err as Error).message;
  }
  return Response.json({
    url: rewrapped.url,
    method: rewrapped.method,
    body: await rewrapped.text(),
    error,
  });
}
