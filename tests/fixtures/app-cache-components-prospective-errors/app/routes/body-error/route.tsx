let calls = 0;

// Returns a body that fails on the first call only. Next.js never reads the
// prospective pass's body, only the final pass's, so the route is prerendered
// and nothing is logged.
export async function GET() {
  calls += 1;
  if (calls === 1) {
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("BOOM (body error route)"));
        },
      }),
    );
  }
  return new Response("body of the second call");
}
