export default {
  serverExternalPackages: ["pathslash"],
  // The route reads these with fs at runtime, as @typescript/vfs reads
  // typescript's lib files under twoslash, so no module trace finds them.
  outputFileTracingIncludes: {
    "/api/lib": [
      "./node_modules/pathslash/*.md",
      "./node_modules/pathslash/LICENSE",
      "./data/*.txt",
    ],
  },
  // Applied after the includes, and to the traced files too. The tests only
  // build this app: dropping the package's dist shows that a directory glob
  // drops the traced files below it, as in Next.js.
  outputFileTracingExcludes: {
    "/api/lib": [
      "./node_modules/pathslash/LICENSE",
      "node_modules/pathslash/dist",
      "node_modules/pathslash/package.json",
    ],
  },
};
