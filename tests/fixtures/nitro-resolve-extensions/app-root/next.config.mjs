// The resolver extensions of Next.js's test/e2e/app-dir/resolve-extensions
// fixture. They configure how the app's own imports resolve; they have no
// `.mjs`, which Nitro's extensionless preset entries need.
const extensions = ["", ".png", ".web.tsx", ".tsx", ".ts", ".jsx", ".js", ".json"];

export default {
  turbopack: {
    resolveExtensions: [...extensions],
  },
  webpack(config) {
    config.resolve.extensions = [...extensions];
    return config;
  },
};
