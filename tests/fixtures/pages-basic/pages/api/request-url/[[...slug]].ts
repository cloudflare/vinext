import type { NextApiRequest, NextApiResponse } from "next";

// Ported from Next.js: test/e2e/middleware-rewrites/app/pages/api/proxy/[[...slug]].js
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  res.status(200).json({ url: req.url, query: req.query });
}
