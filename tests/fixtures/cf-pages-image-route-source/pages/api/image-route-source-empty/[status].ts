// An API route that answers with a success status and no body, which Next.js
// refuses as a /_next/image source with an invalid internal response.
// Used by tests/image-route-source-worker.test.ts.
import type { NextApiRequest, NextApiResponse } from "next";

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  res.status(Number(req.query.status)).end();
}
