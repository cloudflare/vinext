// Reads request data only on a pull after more than the 16 MiB a response
// completion buffers, so the read happens after GET returned. Next.js's
// export reads the whole body before it decides, and writes nothing for it.
export const revalidate = false;

const PREFIX_BYTES = 16 * 1024 * 1024 + 1;

export async function GET(request: Request) {
  const encoder = new TextEncoder();
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulls++ === 0) {
          controller.enqueue(new Uint8Array(PREFIX_BYTES));
          return;
        }
        controller.enqueue(encoder.encode(request.headers.get("user-agent") ?? "no user agent"));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body);
}
