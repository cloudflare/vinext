import fs from "node:fs";
import path from "pathslash";
import { isUnknownRecord } from "./record.js";

function readPackageName(packageJsonPath: string): string | undefined {
  try {
    const pkg: unknown = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
    return isUnknownRecord(pkg) && typeof pkg.name === "string" ? pkg.name : undefined;
  } catch {
    // An unreadable package.json is not the package being looked for.
    return undefined;
  }
}

/**
 * Finds the `package.json` of `packageName` the way Node resolves it from
 * `resolver`'s location, so it works with any installer layout Node's
 * resolution supports (hoisted, pnpm's virtual store, Yarn PnP).
 */
export function resolvePackageJsonPath(packageName: string, resolver: NodeRequire): string | null {
  try {
    return resolver.resolve(`${packageName}/package.json`);
  } catch {
    // Some packages only expose subpath exports (for example `rsc-html-stream`,
    // which exports `./server` but not `.` or `./package.json`). resolver.resolve()
    // cannot access those hidden paths, but Node still exposes the installed
    // node_modules lookup locations via resolve.paths().
    const lookupPaths = resolver.resolve.paths(packageName) ?? [];
    for (const lookupPath of lookupPaths) {
      const candidate = path.join(lookupPath, packageName, "package.json");
      if (fs.existsSync(candidate) && readPackageName(candidate) === packageName) {
        return candidate;
      }
    }

    // Some packages do not export ./package.json via exports map.
    // Fallback: resolve package entry and walk up to the nearest matching package.json.
    try {
      const entryPath = resolver.resolve(packageName);
      let dir = path.dirname(entryPath);
      while (dir !== path.dirname(dir)) {
        const candidate = path.join(dir, "package.json");
        if (fs.existsSync(candidate) && readPackageName(candidate) === packageName) {
          return candidate;
        }
        dir = path.dirname(dir);
      }
    } catch {
      // fallthrough to null
    }
    return null;
  }
}
