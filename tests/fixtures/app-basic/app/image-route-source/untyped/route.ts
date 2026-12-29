// A /_next/image source a Route Handler serves as PNG bytes without an image
// Content-Type, and with headers of its own that belong to it, not the image.
// Used by tests/app-router-production-server.test.ts.
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X8mN6QAAAABJRU5ErkJggg==",
  "base64",
);

export function GET() {
  return new Response(pixel, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "public, max-age=86400",
      "Set-Cookie": "image-route-source=1; Path=/",
      "X-Image-Route-Source": "1",
    },
  });
}
