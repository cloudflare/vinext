// Redirects to a /_next/static path the build emitted no file for, which
// tests/vite-preview.test.ts answers from a preview middleware.
export function GET() {
  return new Response(null, {
    status: 307,
    headers: { Location: "/_next/static/media/dynamic.png" },
  });
}
