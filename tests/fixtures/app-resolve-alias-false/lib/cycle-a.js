// 'some-lib' is aliased to `false` in next.config.mjs. cycle-b.js imports
// this module back and calls read() while this module's body hasn't run yet:
// imported bindings are initialized before any module body, so it still reads
// `undefined`.
import { someExport as namedImport } from "some-lib";
import defaultImport from "some-lib";
import { readDuringCycle } from "./cycle-b.js";

export function read() {
  return {
    namedImportIsUndefined: namedImport === undefined,
    defaultImportIsUndefined: defaultImport === undefined,
  };
}

export { readDuringCycle };
