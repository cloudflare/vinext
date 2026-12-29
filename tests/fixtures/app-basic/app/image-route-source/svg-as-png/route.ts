// A /_next/image source a Route Handler labels `image/png` while its bytes are
// SVG. Next.js types a source by its bytes, so the endpoint still refuses it.
// Used by tests/app-router-production-server.test.ts.
export function GET() {
  return new Response(
    '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>',
    { headers: { "Content-Type": "image/png" } },
  );
}
