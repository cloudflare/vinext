// The package next.config.mjs aliases to `false`, imported with an escape in
// its specifier. node_modules/optional-dep-user does the same in a dependency.
import * as namespaceImport from "some\u002dlib";
import defaultImport, { someExport as namedImport } from "some\x2dlib";
import { commentedImportIsUndefined } from "../../../lib/commented-escape.js";

export function GET() {
  return Response.json({
    namespaceImport,
    namedImportIsUndefined: namedImport === undefined && commentedImportIsUndefined,
    defaultImportIsUndefined: defaultImport === undefined,
  });
}
