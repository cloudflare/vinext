// 'partly-aliased-lib' is aliased to `false` in next.config.mjs. Turbopack
// matches the alias on the request's path: the package root is empty, with or
// without a query, and a subpath resolves as usual.
import * as root from "partly-aliased-lib";
import * as queried from "partly-aliased-lib?query";
import { rootValue as queriedNamed } from "partly-aliased-lib?query";
import { subValue } from "partly-aliased-lib/sub";
// 'partly-aliased-lib/sub?query' is a key of its own, set to `false`, which
// Turbopack never matches: a module request's path ends at its query.
import { subValue as queriedSubValue } from "partly-aliased-lib/sub?query";
// '#optional' is aliased to `false` too: a `#` that starts a specifier isn't a
// hash.
import { someExport as internalNamed } from "#optional";

export function GET() {
  return Response.json({
    root,
    queried,
    queriedNamedIsUndefined: queriedNamed === undefined,
    subValue,
    queriedSubValue,
    internalNamedIsUndefined: internalNamed === undefined,
  });
}
