// Returns a Response after reading its first chunk. Next.js's export reads
// the body with `response.blob()`, which rejects it, so the build fails
// instead of writing only the second chunk.
export const dynamic = "force-static";

export async function GET(): Promise<Response> {
  const encoder = new TextEncoder();
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("first chunk "));
        controller.enqueue(encoder.encode("second chunk"));
        controller.close();
      },
    }),
  );
  const reader = response.body!.getReader();
  await reader.read();
  reader.releaseLock();
  return response;
}
