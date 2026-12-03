import type { NextApiRequest, NextApiResponse } from "next";
import { recordedSideEffects } from "../../side-effect-module";

// Next.js bundles API routes without _document, _app or pages, so none of
// their module side effects have run when this module loads.
const sideEffectsAtImport = recordedSideEffects();

export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  res.status(200).json(sideEffectsAtImport);
}
