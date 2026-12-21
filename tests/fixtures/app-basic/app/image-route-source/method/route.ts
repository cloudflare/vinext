// A /_next/image source that answers each method differently. Next.js runs a
// local source with the image request's method, and HEAD as GET.
// Used by tests/app-router-production-server.test.ts.
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X8mN6QAAAABJRU5ErkJggg==",
  "base64",
);

export function GET() {
  return new Response("not an image", { headers: { "Content-Type": "text/plain" } });
}

export function POST() {
  return new Response(pixel, { headers: { "Content-Type": "image/png" } });
}
