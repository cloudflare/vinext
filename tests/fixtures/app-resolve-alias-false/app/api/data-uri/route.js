// 'data:text/plain,empty' is aliased to `false` in next.config.mjs. Turbopack
// parses a URI request with a data URI remainder as `Request::DataUri`, whose
// pattern is `data:` and the remainder whatever its protocol, so that key
// matches this request.
import * as namespaceImport from "optional-uri:text/plain,empty";
import defaultImport, { someExport as namedImport } from "optional-uri:text/plain,empty";

export function GET() {
  return Response.json({
    namespaceImport,
    namedImportIsUndefined: namedImport === undefined,
    defaultImportIsUndefined: defaultImport === undefined,
  });
}
