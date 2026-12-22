// A top-level require() whose extra arguments hold three function-scoped
// calls: they are hidden, and vite-plugin-commonjs deletes them with the
// hoisted call. Its dynamic require() generates the placeholder three times
// (dynamic/__vn000.js), as many as were hidden, so counting can't tell them
// apart.
require("./side-effect", () => require("#condition"), () => require("#condition"), () =>
  require("#condition"));

export function loadDynamicEqualCount(name) {
  return require("./dynamic/" + name);
}
