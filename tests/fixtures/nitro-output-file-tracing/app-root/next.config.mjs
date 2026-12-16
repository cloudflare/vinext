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
  // Applied to the traced files, not the includes: Turbopack adds the includes
  // after the excludes ran, so the included LICENSE still ships. The tests
  // only build this app: dropping the package's dist shows that a directory
  // glob drops the traced files below it, as in Next.js.
  outputFileTracingExcludes: {
    "*": [
      "./node_modules/pathslash/LICENSE",
      "node_modules/pathslash/dist",
      // Dropped from standalone output. Under Nitro, nf3 writes each traced
      // package's manifest whatever its file list says, so it still ships.
      "node_modules/pathslash/package.json",
      // The server's own runtime files are excludable too, as Next.js's are.
      "node_modules/vinext/dist/cli.js",
    ],
    // vinext builds one server for every route, so an exclude for one route
    // would also drop the file for /api/lib, which needs it.
    "/admin": ["./node_modules/pathslash/README.md"],
  },
};
