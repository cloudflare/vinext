export default {
  serverExternalPackages: ["pathslash"],
  // The route reads these with fs at runtime, as @typescript/vfs reads
  // typescript's lib files under twoslash, so no module trace finds them.
  outputFileTracingIncludes: {
    "/api/lib": [
      "./node_modules/pathslash/*.md",
      "./node_modules/pathslash/LICENSE",
      "./data/*.txt",
      // Matches the assets/nested directory, which ships with what's below it.
      "./assets/*",
    ],
  },
  // Applied after the includes, and to the traced files too. The tests only
  // build this app: dropping the package's dist shows that a directory glob
  // drops the traced files below it, as in Next.js.
  outputFileTracingExcludes: {
    "*": [
      "./node_modules/pathslash/LICENSE",
      "node_modules/pathslash/dist",
      "node_modules/pathslash/package.json",
      // The server's own runtime files are excludable too, as Next.js's are.
      "node_modules/vinext/dist/cli.js",
    ],
    // vinext builds one server for every route, so an exclude for one route
    // would also drop the file for /api/lib, which needs it.
    "/admin": ["./node_modules/pathslash/README.md"],
  },
};
