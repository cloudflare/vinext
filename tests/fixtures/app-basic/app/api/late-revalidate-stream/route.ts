import { revalidateTag, unstable_cache } from "next/cache";

// The cached value the stream invalidates after its first chunk.
let version = 0;
const readVersion = unstable_cache(async () => version, ["late-stream-version"], {
  tags: ["late-worker"],
});

export async function GET(request: Request) {
  const url = new URL(request.url);

  if (url.searchParams.get("reset") === "1") {
    version = 0;
    revalidateTag("late-worker");
    return Response.json({ version });
  }

  if (url.searchParams.get("check") === "1") {
    return Response.json({ value: await readVersion(), version });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode("first"));
      // A real stream producer continues after the handler returned.
      await new Promise((resolve) => setTimeout(resolve, 20));
      version += 1;
      revalidateTag("late-worker");
      controller.enqueue(encoder.encode("second"));
      controller.close();
    },
  });
  return new Response(stream);
}
