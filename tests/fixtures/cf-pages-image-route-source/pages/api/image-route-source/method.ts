// A /_next/image source that answers each method differently. Next.js runs a
// local source with the image request's method, and HEAD as GET.
// Used by tests/image-route-source-worker.test.ts.
import type { NextApiRequest, NextApiResponse } from "next";

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X8mN6QAAAABJRU5ErkJggg==",
  "base64",
);

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method === "POST") {
    res.setHeader("Content-Type", "image/png");
    res.send(pixel);
    return;
  }
  res.setHeader("Content-Type", "text/plain");
  res.send("not an image");
}
