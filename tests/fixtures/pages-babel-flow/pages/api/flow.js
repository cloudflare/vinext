// @flow
// An API route, which vinext classifies by its path, not its exports: its
// Babel-only syntax (an exact object type) is Babel's to compile.
type Body = {| ok: boolean |};

export default function handler(req: any, res: any) {
  const body: Body = { ok: true };
  res.status(200).json(body);
}
