// A require() with a second argument, a require() whose module has a side
// effect. JavaScript evaluates the argument when the call runs, so that
// module must load; vite-plugin-commonjs hoists both calls, as before.
export function loadMultiArgument() {
  const { value } = require("./dynamic/__vn000.js", require("./argument-side-effect"));
  return `${value},${globalThis.__argumentSideEffect}`;
}
