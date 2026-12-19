// Returns a 500 whose body fails on its first read. Next.js's export skips a
// status it doesn't write without reading the body, so the build still passes.
export const dynamic = "force-static";

export async function GET() {
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        throw new Error("error body is never read at build");
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: 500 });
}
