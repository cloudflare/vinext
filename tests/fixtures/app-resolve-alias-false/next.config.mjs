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
  // A package-internal (`#`) specifier.
  "#optional": false,
  // URI specifiers, matched exactly, query included: neither
  // `optional-uri:lib?query` nor `optional-uri:other` is aliased.
  "optional-uri:lib": false,
  "optional-uri:other?raw": false,
  // Data URI specifiers. Turbopack matches a data URI request of any protocol
  // as `data:` and its remainder, so the `data:` key matches
  // `optional-uri:text/plain,empty`, and the other key matches nothing.
  "data:text/plain,empty": false,
  "optional-uri:text/plain,raw": false,
  // A string alias, and a subpath of it set to `false` after it. Turbopack
  // matches each key exactly, so `overlap-lib/sub` is empty.
  "overlap-lib": "./lib/overlap-lib",
  "overlap-lib/sub": false,
  // Keys with a query or hash of their own. Turbopack matches a module request
  // on its path, which ends at its first `?` or `#`, so these match nothing.
  "partly-aliased-lib/sub?query": false,
  "partly-aliased-lib/sub#fragment": false,
  // The empty key. Turbopack parses the empty request as `Request::Empty`, so
  // this matches only it: neither `#unaliased` nor `?raw`.
  "": false,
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
