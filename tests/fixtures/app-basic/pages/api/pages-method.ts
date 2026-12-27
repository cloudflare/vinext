import type { NextApiRequest, NextApiResponse } from "next";

// Reports the method a Pages API route sees, for raw-method requests (TRACE).
// With ?throw, it throws instead, for the method onRequestError() reports.
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.query.throw !== undefined) throw new Error(`pages-method ${req.method} error`);
  res.status(200).json({ method: req.method });
}
