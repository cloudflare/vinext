// 'optional-uri:other?raw' is aliased to `false` in next.config.mjs, and
// 'optional-uri:other' isn't. Turbopack keeps a URI request whole, query
// included, so this key matches it exactly.
import * as namespaceImport from "optional-uri:other?raw";
import defaultImport, { someExport as namedImport } from "optional-uri:other?raw";

export function GET() {
  return Response.json({
    namespaceImport,
    namedImportIsUndefined: namedImport === undefined,
    defaultImportIsUndefined: defaultImport === undefined,
  });
}
