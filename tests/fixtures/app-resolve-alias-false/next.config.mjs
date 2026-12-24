// Ported from Next.js: test/e2e/app-dir/turbopack-resolve-alias-false/next.config.js
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/turbopack-resolve-alias-false/next.config.js
// Alias a non-existent module to `false` to resolve it as an empty module.
const aliases = {
  "some-lib": false,
  // Also aliased by a user Vite `resolve.alias` in one test, which wins.
  "overridden-lib": false,
  // Installed in the fixture. Only the exact specifier is aliased, so
  // `partly-aliased-lib/sub` still resolves to the package's module.
  "partly-aliased-lib": false,
  // Key shapes vinext doesn't support for `false`, which it ignores, as
  // before it supported `false`: a package-internal key, a URI key, a key with
  // a query of its own and the empty key.
  "#optional": false,
  "optional-uri:lib": false,
  "partly-aliased-lib/sub?query": false,
  "": false,
  // A string alias, and a subpath of it set to `false` after it. Turbopack
  // matches each key exactly, so `overlap-lib/sub` is empty.
  "overlap-lib": "./lib/overlap-lib",
  "overlap-lib/sub": false,
};

export default {
  turbopack: {
    resolveAlias: aliases,
  },
  webpack(config, { isServer }) {
    Object.assign(config.resolve.alias, aliases);
    // Webpack aliases are per compiler: each of these is `false` in one only,
    // which vinext ignores.
    config.resolve.alias[isServer ? "per-compiler-lib/server" : "per-compiler-lib/client"] = false;
    return config;
  },
};
