import type { NextApiRequest, NextApiResponse } from "next";

// Reports the method a Pages API route sees, for raw-method requests (TRACE).
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  res.status(200).json({ method: req.method });
}
