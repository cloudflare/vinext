/**
 * Query parameter the production server adds to a server entry's URL when it
 * imports the entry again after a rebuild to the same output path.
 *
 * Kept apart from `rebuild-import-scope.ts`, which the production server only
 * loads for such a rebuild.
 */
export const REBUILD_IMPORT_PARAM = "vinext-rebuild";
