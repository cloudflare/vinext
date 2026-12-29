// `dynamic-esm-package` is aliased to `false`, which matches only that exact
// specifier: `dynamic-esm-package/entry` is still externalized for Pages.
const aliases = { "preact/compat": "react", "dynamic-esm-package": false };

export default {
  pageExtensions: ["js", "jsx", "ts", "tsx", "mdx"],
  serverExternalPackages: ["app-esm-package1", "app-esm-package2", "app-cjs-esm-package"],
  transpilePackages: ["explicit-esm-package"],
  experimental: { optimizePackageImports: ["optimized-esm-package"] },
  turbopack: { resolveAlias: aliases },
  webpack(config) {
    config.resolve.alias = { ...config.resolve.alias, ...aliases };
    return config;
  },
};
