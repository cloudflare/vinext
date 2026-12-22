// A /_next/image source a Route Handler serves as SVG, which the image
// endpoint refuses without `images.dangerouslyAllowSVG`.
// Used by tests/app-router-production-server.test.ts.
export function GET() {
  return new Response(
    '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>',
    { headers: { "Content-Type": "image/svg+xml" } },
  );
}
