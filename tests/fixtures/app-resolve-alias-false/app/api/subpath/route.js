// 'partly-aliased-lib' is aliased to `false` in next.config.mjs. The alias
// matches only the exact specifier, as Turbopack's exact alias pattern does:
// the package root is empty, and a subpath resolves as usual.
import * as root from "partly-aliased-lib";
import { subValue } from "partly-aliased-lib/sub";

export function GET() {
  return Response.json({ root, subValue });
}
