import type { NextApiRequest, NextApiResponse } from "next";
import sideEffect from "../../side-effect-module";

// Next.js bundles each API route on its own and loads it on its first request,
// so this side effect must never reach the page's module scope.
sideEffect("api");

export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  res.status(200).json({ ok: true });
}
