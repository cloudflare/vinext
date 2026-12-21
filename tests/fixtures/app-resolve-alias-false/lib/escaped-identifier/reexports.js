// 'some-lib' is aliased to `false` in next.config.mjs. The escape spells
// `__vinext_empty_alias_export`, so the binding vinext generates for the
// re-export below must be named differently. Not formatted: the formatter
// would remove the escape.
export { someExport as escapedModuleExport } from "some-lib";

const __vinext_empty_alias_\u0065xport = "local";
export const localBinding = __vinext_empty_alias_\u0065xport;
