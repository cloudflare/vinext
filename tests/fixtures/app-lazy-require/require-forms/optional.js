// Rolldown keeps an optional require() a runtime call, so vite-plugin-commonjs
// still hoists it, after its pre-resolution under the `require` condition.
export function conditionWithOptionalCall() {
  return require?.("#condition").condition;
}
