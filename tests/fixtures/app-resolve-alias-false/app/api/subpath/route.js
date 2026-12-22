// 'partly-aliased-lib' is aliased to `false` in next.config.mjs. Turbopack
// matches the alias on the request's path: the package root is empty, with or
// without a query, and a subpath resolves as usual.
import * as root from "partly-aliased-lib";
import * as queried from "partly-aliased-lib?query";
import { rootValue as queriedNamed } from "partly-aliased-lib?query";
import { subValue } from "partly-aliased-lib/sub";

export function GET() {
  return Response.json({
    root,
    queried,
    queriedNamedIsUndefined: queriedNamed === undefined,
    subValue,
  });
}
