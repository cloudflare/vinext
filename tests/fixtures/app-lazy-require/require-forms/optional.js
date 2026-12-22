// An optional require() call, which vite-plugin-commonjs hoists like a plain
// call, and webpack bundles lazily like one. This module has no other
// CommonJS syntax, so vite-plugin-commonjs leaves it once the calls are hidden.
export function loadWithOptionalCall() {
  require?.("../app/separate-file");
}

export function conditionWithOptionalCall() {
  return require?.("#condition").condition;
}

// A relative module with no exports, which only the bundle can load: it isn't
// next to the built chunk, so a runtime require() of it would throw.
export function sideEffectWithOptionalCall() {
  require?.("./side-effect");
  return globalThis.__optionalSideEffect;
}
