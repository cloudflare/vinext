import type { NextApiRequest, NextApiResponse } from "next";

// A Node.js API route: Next.js compiles it for Node.js, which keeps the URL a
// `file:` URL naming the source file.
export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  let protocol = "unresolved";
  try {
    protocol = new URL("../../src/text-file.txt", import.meta.url).protocol;
  } catch {}
  res.status(200).send(protocol);
}
