import fs from "node:fs/promises";
import path from "node:path";

/** The workspace example whose dependencies a generated Nitro test app uses. */
export const NITRO_EXAMPLE_DIR = path.resolve(import.meta.dirname, "../examples/app-router-nitro");

/** The example's own node_modules: nitro, vinext, React and Vite. */
export const NITRO_NODE_MODULES = path.join(NITRO_EXAMPLE_DIR, "node_modules");

/**
 * Creates an empty, unique app root inside examples/app-router-nitro, so the
 * build resolves packages the way the example does: the example's own
 * node_modules first, then the workspace root's (where @vitejs/plugin-rsc,
 * which vinext's generated RSC entries import from the app, is installed).
 * A root in the OS temp dir links only the example's node_modules and misses
 * the workspace levels above it. Each test gets its own root, so concurrent
 * builds never share an output directory. The directory is gitignored.
 */
export async function createNitroExampleAppRoot(prefix: string): Promise<string> {
  const parent = path.join(NITRO_EXAMPLE_DIR, ".test-apps");
  await fs.mkdir(parent, { recursive: true });
  return fs.mkdtemp(path.join(parent, prefix));
}
