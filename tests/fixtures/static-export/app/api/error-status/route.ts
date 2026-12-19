// Returns a 500 whose body fails after its first chunk. Next.js's export
// skips a status it doesn't write without reading the body, so the build
// still passes.
export const dynamic = "force-static";

export async function GET() {
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulls++ === 0) {
          controller.enqueue(new TextEncoder().encode("error page"));
          return;
        }
        throw new Error("error body is never read at build");
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: 500 });
}
