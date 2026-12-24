import type { NextApiRequest, NextApiResponse } from "next";

// Reached through middleware (see middleware.ts's matcher), like the API
// routes of Next.js's test/e2e/middleware-fetches-with-body.
export const config = { api: { bodyParser: { sizeLimit: "8b" } } };

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  res.status(200).json({ body: req.body });
}
