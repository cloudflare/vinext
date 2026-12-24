// The package next.config.mjs aliases to `false`, imported with an escape in
// its specifier. node_modules/optional-dep-user does the same in a dependency.
import * as namespaceImport from "some\u002dlib";
import defaultImport, { someExport as namedImport } from "some\x2dlib";

export function GET() {
  return Response.json({
    namespaceImport,
    namedImportIsUndefined: namedImport === undefined,
    defaultImportIsUndefined: defaultImport === undefined,
  });
}
