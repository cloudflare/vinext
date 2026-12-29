// 'some-lib' is aliased to `false` in next.config.mjs. Imported bindings are
// initialized before the module body runs, so reading them above their
// import declarations gives `undefined`, not a ReferenceError.
const readBeforeImport = {
  namedImportIsUndefined: namedImport === undefined,
  defaultImportIsUndefined: defaultImport === undefined,
};

import { someExport as namedImport } from "some-lib";
import defaultImport from "some-lib";

export function GET() {
  return Response.json(readBeforeImport);
}
