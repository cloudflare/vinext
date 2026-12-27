// Ported from Next.js: test/e2e/og-api/app/app/pixel/[id]/route.js
// https://github.com/vercel/next.js/blob/canary/test/e2e/og-api/app/app/pixel/[id]/route.js
// Used by tests/app-router-production-server.test.ts as a /_next/image source.
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X8mN6QAAAABJRU5ErkJggg==",
  "base64",
);

export async function GET() {
  return new Response(pixel, {
    headers: {
      "Content-Type": "image/png",
    },
  });
}
