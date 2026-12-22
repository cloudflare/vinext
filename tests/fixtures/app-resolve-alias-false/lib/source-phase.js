// A source-phase import of 'some-lib', aliased to `false` in next.config.mjs.
import source someLibSource from "some-lib";

export const values = { sourceImportIsUndefined: someLibSource === undefined };
