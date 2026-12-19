// Only one arm turns the Babel config off, so it may be in use.
export default {
  experimental: process.env.USE_BABEL
    ? { turbopackUseBuiltinBabel: true }
    : { turbopackUseBuiltinBabel: false },
};
