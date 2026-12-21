// The package next.config.mjs aliases to `false`, imported with an escape in
// its specifier and a comment before it. No other spelling of the specifier
// appears in this module.
import { someExport } from /* comment */ "some\u002dlib";

export const commentedImportIsUndefined = someExport === undefined;
