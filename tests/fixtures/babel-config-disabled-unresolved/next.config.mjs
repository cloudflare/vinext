import importedExperimental from "./shared-experimental.mjs";

// The imported arm may turn the Babel config back on.
export default {
  experimental: process.env.NO_BABEL ? { turbopackUseBuiltinBabel: false } : importedExperimental,
};
