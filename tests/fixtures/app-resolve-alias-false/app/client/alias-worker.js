// 'some-lib' is aliased to `false` in next.config.mjs. Worker bundles resolve
// it to the empty module too.
import * as namespaceImport from "some-lib";
import defaultImport, { someExport as namedImport } from "some-lib";

// A module namespace can't be structured-cloned, so post the values as JSON.
self.postMessage(
  JSON.stringify({
    namespaceImport,
    namedImportIsUndefined: namedImport === undefined,
    defaultImportIsUndefined: defaultImport === undefined,
  }),
);
