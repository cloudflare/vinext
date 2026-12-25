import { headers } from "next/headers";

export function GET() {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode("start "));
        await new Promise((resolve) => setTimeout(resolve, 50));
        const value = (await headers()).get("user-agent");
        controller.enqueue(encoder.encode(value ? "has-user-agent" : "no-user-agent"));
        controller.close();
      },
    }),
  );
}
