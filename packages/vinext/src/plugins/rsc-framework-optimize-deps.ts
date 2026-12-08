import fs from "node:fs";
import path from "pathslash";
import { packageNameFromSpecifier } from "../utils/package-name.js";
import { canonicalizeFilePath, NODE_MODULES_PATH_RE } from "../utils/path.js";
import { readJsonFile } from "../utils/safe-json-file.js";

// Startup bound for the directive walk. A package past it stays excluded, as
// @vitejs/plugin-rsc decided, so the cap only costs the pre-bundling.
const MAX_PACKAGE_FILES = 4000;
// A directive is at the top of a module, after license banners at most.
const DIRECTIVE_HEAD_BYTES = 16 * 1024;
// Shipped TypeScript sources count too: an exports condition can select them.
const SCRIPT_FILE_RE = /(?<!\.d)\.(?:[cm]?[jt]s|[jt]sx)$/;

const LEADING_TRIVIA_RE = /^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/;
const DIRECTIVE_RE = /^(["'])([^"'\\\n]*)\1\s*;?/;

type PackageJson = {
  name?: unknown;
  peerDependencies?: Record<string, unknown>;
};

/**
 * Packages @vitejs/plugin-rsc excluded from the `rsc` optimizer that hold no
 * server/client boundary, so the Cloudflare dev optimizer can pre-bundle them.
 *
 * plugin-rsc's crawlFrameworkPkgs (vitefu) excludes from the rsc and ssr
 * optimizers every installed package whose package.json lists `react` as a
 * peer dependency, optional ones included, so a package's "use client" modules
 * stay raw and become client references. The rsc environment then serves such
 * a package's files one by one, and plugin-rsc's `rsc:virtual-client-package`
 * resolveId re-resolves each of their bare imports from `<root>/index.html`.
 * That importer is outside node_modules, so Vite registers every dependency of
 * the excluded package (`@better-auth/core`, `jose`, `@noble/hashes/hkdf.js`)
 * as a late discovery while the request runs. A large graph such as
 * `better-auth/plugins` arrives in waves; each re-optimizes `deps_rsc`, removes
 * the chunks the Workers module runner still imports, and reloads, so the
 * request hangs or fails with "The file does not exist ... deps_rsc"
 * (cloudflare/vinext#2813).
 *
 * A package whose modules carry no directive has no client reference to keep,
 * so pre-bundling it is what Vite does for any other dependency: once it is no
 * longer excluded, the scanner records the app's own imports of it and the
 * first optimize bundles its whole graph.
 *
 * `excludes` is the resolved rsc exclude list. `explicitExcludes` holds the
 * ones the app, an earlier plugin or vinext itself asked for; those stay.
 */
export function findPrebundlableFrameworkExcludes(
  excludes: readonly string[],
  root: string,
  explicitExcludes: ReadonlySet<string>,
): string[] {
  const prebundlable: string[] = [];
  for (const id of new Set(excludes)) {
    if (
      explicitExcludes.has(id) ||
      // plugin-rsc excludes its own runtime on purpose, not as a framework
      // package: its modules import the plugin's virtual modules.
      id === "@vitejs/plugin-rsc" ||
      packageNameFromSpecifier(id) !== id
    ) {
      continue;
    }
    const packageDir = findInstalledPackageDir(root, id);
    if (!packageDir) continue;
    const pkg = readJsonFile<PackageJson>(path.join(packageDir, "package.json"));
    // plugin-rsc's isFrameworkPkgByJson. Anything else in the list came from
    // another plugin (Cloudflare's builtins, for one) for its own reason.
    if (!pkg || pkg.name !== id || !pkg.peerDependencies || !("react" in pkg.peerDependencies)) {
      continue;
    }
    if (packageHasNoDirectives(packageDir)) prebundlable.push(id);
  }
  return prebundlable;
}

function findInstalledPackageDir(directory: string, packageName: string): string | null {
  while (true) {
    const packageDir = path.join(directory, "node_modules", packageName);
    if (fs.existsSync(path.join(packageDir, "package.json"))) {
      const realPackageDir = canonicalizeFilePath(packageDir);
      // A linked workspace package is source the app owns, not a dependency
      // the optimizer would pre-bundle.
      return NODE_MODULES_PATH_RE.test(realPackageDir) ? realPackageDir : null;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

/**
 * Whether no published module of the package starts with a directive other
 * than "use strict" ("use client", "use server", "use cache"). Any of them
 * makes the package keep plugin-rsc's exclusion, even one the app never
 * imports: the walk cannot know which entries the server graph reaches.
 */
function packageHasNoDirectives(packageDir: string): boolean {
  const pending = [packageDir];
  let files = 0;
  const head = Buffer.alloc(DIRECTIVE_HEAD_BYTES);
  while (pending.length > 0) {
    const dir = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        // Nested installs are other packages, with their own decision.
        if (entry.name !== "node_modules") pending.push(path.join(dir, entry.name));
        continue;
      }
      if (!entry.isFile() || !SCRIPT_FILE_RE.test(entry.name)) continue;
      if (++files > MAX_PACKAGE_FILES) return false;
      let code: string;
      try {
        const fd = fs.openSync(path.join(dir, entry.name), "r");
        try {
          const bytesRead = fs.readSync(fd, head, 0, DIRECTIVE_HEAD_BYTES, 0);
          code = head.toString("utf-8", 0, bytesRead);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return false;
      }
      if (hasBoundaryDirective(code)) return false;
    }
  }
  return true;
}

function hasBoundaryDirective(code: string): boolean {
  let rest = code.charCodeAt(0) === 0xfeff ? code.slice(1) : code;
  if (rest.startsWith("#!")) {
    const newline = rest.indexOf("\n");
    rest = newline === -1 ? "" : rest.slice(newline + 1);
  }
  for (;;) {
    rest = rest.slice(LEADING_TRIVIA_RE.exec(rest)?.[0].length ?? 0);
    const match = DIRECTIVE_RE.exec(rest);
    if (!match) return false;
    if (match[2] !== "use strict") return true;
    rest = rest.slice(match[0].length);
  }
}
