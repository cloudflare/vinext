let calls = 0;
let saved = "nothing yet";

// Queues a request read on its first call and throws. The read runs once the
// call is discarded, before the next call. Next.js's prerender throws on a
// request read, so the next call never returns request data as static.
export async function GET(request: Request) {
  calls += 1;
  if (calls === 1) {
    setImmediate(() => {
      try {
        saved = `request host ${request.headers.get("host") ?? "none"}`;
      } catch {
        saved = "request read rejected";
      }
    });
    throw new Error("BOOM (queued request read route)");
  }
  return new Response(`saved: ${saved}`);
}
