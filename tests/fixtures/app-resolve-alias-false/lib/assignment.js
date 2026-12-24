// 'some-lib' is aliased to `false` in next.config.mjs. Its imported bindings
// stay read-only: assigning to one throws a TypeError. No route imports this
// module, because a build rejects the assignments, as it does for any import.
import { someExport as namedImport } from "some-lib";
import defaultImport from "some-lib";

function throwsTypeError(assign) {
  try {
    assign();
    return false;
  } catch (error) {
    return error instanceof TypeError;
  }
}

export function assignToImports() {
  return {
    namedAssignmentThrew: throwsTypeError(() => {
      namedImport = 1;
    }),
    defaultAssignmentThrew: throwsTypeError(() => {
      defaultImport = 1;
    }),
    namedImportIsUndefined: namedImport === undefined,
    defaultImportIsUndefined: defaultImport === undefined,
  };
}
