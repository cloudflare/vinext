import { revalidateTag, unstable_cache } from "next/cache";

let version = 0;
const readVersion = unstable_cache(async () => version, ["abort-race-version"], {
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

  const controller = new AbortController();
  const stopped = new Promise<{ kind: "stop" }>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve({ kind: "stop" }), { once: true });
  });
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controllerStream) {
      controllerStream.enqueue(encoder.encode("first"));
      const event = await Promise.race([stopped, new Promise<{ kind: "data" }>(() => {})]);
      if (event.kind === "stop") {
        version += 1;
        revalidateTag("late-worker");
      }
      controllerStream.close();
    },
    cancel() {
      controller.abort();
    },
  });
  return new Response(stream);
}
