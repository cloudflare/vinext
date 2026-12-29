// next.config.mjs aliases `overlap-lib` to `./lib/overlap-lib`, and
// `overlap-lib/sub`, declared after it, to `false`. Turbopack matches both keys
// exactly, so `overlap-lib/sub` gets the empty module rather than
// `lib/overlap-lib/sub.js`.
import { overlapValue } from "overlap-lib";
import * as sub from "overlap-lib/sub";
import { subValue } from "overlap-lib/sub";

export function GET() {
  return Response.json({
    overlapValue,
    sub,
    subValueIsUndefined: subValue === undefined,
  });
}
