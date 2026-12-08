import { createRequire, isBuiltin } from "node:module";
import type { Plugin } from "vite";

/**
 * Node resolves a trailing-slash builtin name (`require("punycode/")`,
 * `require("string_decoder/")`) as a userland package, never as the builtin:
 * the slash forces a node_modules lookup. Libraries such as `tr46` and
 * `readable-stream` rely on this to load the npm copy instead of the
 * deprecated or platform-specific builtin.
 *
 * Server dep optimizers break that rule. The Cloudflare plugin adds every
 * Node builtin to `optimizeDeps.exclude`, and Vite's optimizer treats an
 * excluded name as excluding its subpaths too, so `punycode/` is kept as an
 * external `__require("punycode/")` that the Worker cannot load (#720).
 *
 * Resolve the specifier with Node's own algorithm from the importer before
 * the exclude list is consulted, so the package is bundled like any other
 * CommonJS dependency. Runs only in the optimizer's raw Rolldown pipeline,
 * where Vite's environment resolver (which already handles this) is absent.
 */
export function resolveBuiltinUserlandSpecifier(
  id: string,
  importer: string | undefined,
): string | null {
  if (!importer || !id.endsWith("/") || id.startsWith("node:")) return null;
  const name = id.slice(0, -1);
  // Only a bare top-level builtin name: `node:` prefixed, scoped or nested
  // specifiers cannot collide with a builtin's exclude entry.
  if (name.includes("/") || !isBuiltin(name)) return null;
  try {
    return createRequire(importer).resolve(id);
  } catch {
    // Not installed: keep the default behavior so the error stays the
    // optimizer's (or the runtime's), not a misleading one from here.
    return null;
  }
}

export function createBuiltinUserlandRequirePlugin(): Plugin {
  return {
    name: "vinext:builtin-userland-require:optimize-deps",
    resolveId: {
      filter: { id: /^[a-z0-9_]+\/$/ },
      handler(id, importer) {
        return resolveBuiltinUserlandSpecifier(id, importer);
      },
    },
  };
}
