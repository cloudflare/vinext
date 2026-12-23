// An API route that sends SVG, which the image endpoint refuses without
// `images.dangerouslyAllowSVG`. Used by tests/image-route-source-worker.test.ts.
import type { NextApiRequest, NextApiResponse } from "next";

export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Content-Type", "image/svg+xml");
  res.send(
    '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>',
  );
}
