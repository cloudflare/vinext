export const local = globalThis.require("./entry-relative.cjs");
export const loaded = local.value;
export const dependency = globalThis.require("./node_modules/dep/index.cjs").value;
