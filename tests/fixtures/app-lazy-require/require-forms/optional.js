// An optional require() call, which vite-plugin-commonjs hoists like a plain
// call, and webpack bundles lazily like one.
export function loadWithOptionalCall() {
  require?.("../app/separate-file");
}

export function conditionWithOptionalCall() {
  return require?.("#condition").condition;
}
