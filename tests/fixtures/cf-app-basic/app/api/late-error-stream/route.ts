import { PHASE_PRODUCTION_BUILD } from "next/constants";

export const revalidate = 60;

export function GET() {
  // `revalidate = 60` makes this handler statically generated at build, and
  // `next build` fails on a generated body that errors (export/routes/
  // app-route.ts reads it with `response.blob()`). The failure under test is
  // a request's, so the build gets a status Next.js doesn't store instead.
  if (globalThis.process?.env?.NEXT_PHASE === PHASE_PRODUCTION_BUILD) {
    return new Response(null, { status: 503 });
  }
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.error(new Error("late route body failure"));
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { "Content-Type": "text/plain" } },
  );
}
