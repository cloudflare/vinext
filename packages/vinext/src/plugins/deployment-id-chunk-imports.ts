import path from "node:path";
import MagicString from "magic-string";
import type { Plugin } from "vite";
import { appendDeploymentIdQuery } from "../utils/deployment-id.js";

/**
 * Give every import between client chunks the deployment query.
 *
 * Next.js with a `deploymentId` (Turbopack) requests every `/_next/` file with
 * `?dpl=<id>` (test/e2e/app-dir/worker asserts it), so a deployment's skew
 * protection can route each chunk request to that deployment. vinext's chunks
 * are native ES modules, and a module's identity is its full URL: an entry
 * loaded as `x.js?dpl=a` that imports `./y.js` resolves `/y.js` without the
 * query, while a preload or another import naming `y.js?dpl=a` would load a
 * second copy of `y.js`, splitting React and router singletons. So the query
 * goes on every URL a chunk is ever loaded under, all through
 * `appendDeploymentIdQuery`: the server's script and preload tags and client
 * reference metadata, `renderBuiltUrl` (Vite's preload dependency lists), and,
 * here, the relative specifiers Rolldown writes for static and dynamic
 * imports between chunks (cloudflare/vinext#3437).
 */
export function appendDeploymentIdToChunkImports(
  code: string,
  chunk: { fileName: string; imports: readonly string[]; dynamicImports: readonly string[] },
  deploymentId: string,
): MagicString | null {
  const specifiers = new Set<string>();
  const importerDir = path.posix.dirname(chunk.fileName);
  for (const file of [...chunk.imports, ...chunk.dynamicImports]) {
    if (!/\.m?js$/.test(file)) continue;
    let specifier = path.posix.relative(importerDir, file);
    if (!specifier.startsWith(".")) specifier = `./${specifier}`;
    specifiers.add(specifier);
  }
  if (specifiers.size === 0) return null;

  let output: MagicString | null = null;
  for (const specifier of specifiers) {
    const versioned = appendDeploymentIdQuery(specifier, deploymentId);
    // Only the exact quoted specifier: a hashed chunk file name names that
    // chunk and nothing else, and string literals of user code are left alone.
    for (const quote of ['"', "'", "`"]) {
      const needle = quote + specifier + quote;
      let index = code.indexOf(needle);
      while (index !== -1) {
        output ??= new MagicString(code);
        output.appendLeft(index + 1 + specifier.length, versioned.slice(specifier.length));
        index = code.indexOf(needle, index + needle.length);
      }
    }
  }
  return output;
}

export function createDeploymentIdChunkImportsPlugin(
  getDeploymentId: () => string | undefined,
  options: {
    /**
     * For Vite's web worker bundles (`worker.plugins`), whose chunks load in
     * the browser too. A worker that dynamically imports a module loads it as
     * a `/_next/static` chunk, which needs the query like any other
     * (test/e2e/app-dir/worker "should support web workers with dynamic
     * imports"). A worker bundle's plugin context has no client environment
     * to check.
     */
    worker?: boolean;
  } = {},
): Plugin {
  return {
    name: "vinext:deployment-id-chunk-imports",
    apply: "build",
    // After Vite's own renderChunk work (preload helpers, asset URLs), so the
    // import specifiers are the final ones.
    enforce: "post",
    renderChunk(code, chunk) {
      if (!options.worker && this.environment?.config.consumer !== "client") return null;
      const deploymentId = getDeploymentId();
      if (!deploymentId) return null;
      const output = appendDeploymentIdToChunkImports(code, chunk, deploymentId);
      if (!output) return null;
      return {
        code: output.toString(),
        map:
          this.environment?.config.build.sourcemap === false
            ? null
            : output.generateMap({ hires: "boundary" }),
      };
    },
  };
}
