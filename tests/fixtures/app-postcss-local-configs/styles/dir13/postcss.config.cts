// A CommonJS TypeScript config that fills `exports` with `Object.assign`. The
// `exports` binding in this comment and the nested ones below are not the
// module's: const exports = {};
const plugin: (options: { color: string }) => unknown = require("../postcss-plugin.js");

function unrelated(exports: unknown) {
  const module = { exports };
  return module;
}
void unrelated;

Object.assign(exports, { plugins: [plugin({ color: "plum" })] });
