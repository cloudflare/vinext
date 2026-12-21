// 'some-lib' is aliased to `false` in next.config.mjs. An escape in the
// specifier spells the same module.
import * as namespaceImport from "some\u002dlib";
import defaultImport, { someExport as namedImport } from "some\x2dlib";

export function GET() {
  return Response.json({
    namespaceImport,
    namedImportIsUndefined: namedImport === undefined,
    defaultImportIsUndefined: defaultImport === undefined,
  });
}
