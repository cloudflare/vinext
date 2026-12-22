import type { NextApiRequest, NextApiResponse } from "next";

// A Node.js API route whose `config` only names `edge` before a spread that
// overrides it. Next.js ignores a `config` it can't read statically, and the
// evaluated object says `nodejs`: it runs on Node.js and keeps the `file:` URL.
const defaults = { runtime: "nodejs" };
export const config = { runtime: "edge", ...defaults };

export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  let protocol = "unresolved";
  try {
    protocol = new URL("../../src/text-file.txt", import.meta.url).protocol;
  } catch {}
  res.status(200).send(protocol);
}
