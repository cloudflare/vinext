import { after, connection } from "next/server";
import { setTimeout } from "node:timers/promises";

// The route calls a dynamic API while its body streams, after it returned its
// response. Next.js' export (export/routes/app-route.ts) reads the whole body
// before it waits for the route's after() work, so the dynamic API stops it
// first, and work that never settles can't hold up the build.
export default function Icon(): Response {
  after(() => new Promise<never>(() => {}));
  after(new Promise<never>(() => {}));
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      await setTimeout(50);
      try {
        await connection();
      } catch (error) {
        controller.error(error);
        return;
      }
      controller.enqueue(
        new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'),
      );
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "image/svg+xml" } });
}
