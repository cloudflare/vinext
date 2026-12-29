// A /_next/image source that answers each method differently. Next.js runs a
// local source with the image request's method, HEAD as GET, and no body.
// Used by tests/app-router-production-server.test.ts.
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X8mN6QAAAABJRU5ErkJggg==",
  "base64",
);

export function GET() {
  return new Response("not an image", { headers: { "Content-Type": "text/plain" } });
}

// An image, so a source run as HEAD instead of GET would be served.
export function HEAD() {
  return new Response(pixel, { headers: { "Content-Type": "image/png" } });
}

// An image only without a body, so a source given the image request's body
// is refused.
export async function POST(request: Request) {
  if ((await request.text()) !== "") {
    return new Response("unexpected body", { headers: { "Content-Type": "text/plain" } });
  }
  return new Response(pixel, { headers: { "Content-Type": "image/png" } });
}
