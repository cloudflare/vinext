// 'some-lib' is aliased to `false` in next.config.mjs. Re-exported names
// resolve to `undefined`, and a namespace re-export to `{}`.
export { someExport, default as defaultExport } from "some-lib";
export { someExport as otherExport } from "some-lib";
export * as namespaceExport from "some-lib";
