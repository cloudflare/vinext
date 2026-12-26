// The Pages Router counterpart of Next.js' test/e2e/og-api/app/app/pixel/[id]/route.js:
// an API route that sends a 1x1 PNG, used by tests/image-route-source-worker.test.ts
// as a /_next/image source.
import type { NextApiRequest, NextApiResponse } from "next";

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X8mN6QAAAABJRU5ErkJggg==",
  "base64",
);

export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Set-Cookie", "image-route-source=1; Path=/");
  res.send(pixel);
}
