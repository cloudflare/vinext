import shared from "./shared-experimental.mjs";

// The spread after the literal `false` may turn the Babel config back on.
export default {
  experimental: { turbopackUseBuiltinBabel: false, ...shared },
};
