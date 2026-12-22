import type { NextApiRequest, NextApiResponse } from "next";

// Enables preview mode, for the draft-mode Cache-Control of a 404 render.
export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  res.setPreviewData({});
  res.status(200).end("preview enabled");
}
