import type { NextApiRequest, NextApiResponse } from "next";

// Enables preview mode, for the draft-mode Cache-Control of the 404 renders.
export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  res.setPreviewData({});
  res.status(200).end("preview enabled");
}
