/**
 * `outputFileTracingIncludes` / `outputFileTracingExcludes` for the server
 * outputs that ship files from disk: Nitro's `.output/server` and
 * `output: "standalone"`.
 *
 * Next.js adds each include glob (relative to the project root) to the trace
 * of every route its key matches, and drops each exclude glob from it
 * (packages/next/src/build/collect-build-traces.ts). vinext builds one server
 * for every route, so the route keys can't narrow what that server ships:
 * every key's globs apply to the whole output.
 */
import fs from "node:fs";
import path, { toSlash } from "pathslash";

type OutputFileTracingConfig = {
  outputFileTracingIncludes: Record<string, string[]>;
  outputFileTracingExcludes: Record<string, string[]>;
};

export type OutputFileTracingFile = {
  /** The file on disk. */
  source: string;
  /** Its path in the server output, relative to the output's root. */
  target: string;
};

export type OutputFileTracing = {
  /** Included files, minus the excluded ones. */
  includes: OutputFileTracingFile[];
  /** Whether the file at this output-relative path is excluded. */
  isExcluded: (target: string) => boolean;
};

function globsOf(record: Record<string, string[]>): string[] {
  return [...new Set(Object.values(record).flat())];
}

/**
 * Where a file goes in a server output: a package file under
 * `node_modules/<name>/` (the output's packages are flat, as Nitro's and the
 * standalone copy lay them out), any other file at its path from the project
 * root. Files outside the project root that aren't in a package have no place
 * in the output.
 */
function outputFileTracingTarget(root: string, filePath: string): string | null {
  const file = toSlash(filePath);
  const index = file.lastIndexOf("/node_modules/");
  if (index !== -1) {
    const subpath = file.slice(index + "/node_modules/".length);
    const segments = subpath.split("/");
    const nameLength = segments[0]?.startsWith("@") ? 2 : 1;
    if (segments.length > nameLength) return `node_modules/${subpath}`;
  }
  const relative = path.relative(root, file);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith("../") ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return relative;
}

function createExcludeMatcher(root: string, globs: string[]): (target: string) => boolean {
  if (globs.length === 0) return () => false;
  // path.matchesGlob needs Node 22.5.
  if (typeof path.matchesGlob !== "function") {
    console.warn(
      "[vinext] outputFileTracingExcludes needs Node.js 22.5 or later, and is ignored on this version.",
    );
    return () => false;
  }
  const patterns = globs.map((glob) => {
    const slashed = toSlash(glob);
    const relative = path.isAbsolute(slashed) ? path.relative(root, slashed) : slashed;
    return relative.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  });
  // Next.js matches with picomatch's `contains`, so a directory glob also
  // excludes the files below it.
  return (target) =>
    patterns.some(
      (pattern) => path.matchesGlob(target, pattern) || path.matchesGlob(target, `${pattern}/**`),
    );
}

export function resolveOutputFileTracing(
  root: string,
  config: OutputFileTracingConfig,
): OutputFileTracing {
  const realRoot = fs.realpathSync(root);
  const isExcluded = createExcludeMatcher(realRoot, globsOf(config.outputFileTracingExcludes));
  const includes = new Map<string, OutputFileTracingFile>();
  for (const glob of globsOf(config.outputFileTracingIncludes)) {
    for (const match of fs.globSync(toSlash(glob), { cwd: root })) {
      const matched = path.resolve(root, match);
      let source: string;
      try {
        source = fs.realpathSync(matched);
        if (!fs.statSync(source).isFile()) continue;
      } catch {
        continue;
      }
      // The matched path places the file, as Next.js keeps it in the trace: a
      // workspace package linked into node_modules resolves outside the root.
      // The real path covers a match through a link to elsewhere in the root.
      const target =
        outputFileTracingTarget(path.resolve(root), matched) ??
        outputFileTracingTarget(realRoot, source);
      if (target === null || isExcluded(target) || includes.has(target)) continue;
      includes.set(target, { source, target });
    }
  }
  return { includes: [...includes.values()], isExcluded };
}

function hasOutputFileTracingConfig(config: OutputFileTracingConfig): boolean {
  return (
    Object.keys(config.outputFileTracingIncludes).length > 0 ||
    Object.keys(config.outputFileTracingExcludes).length > 0
  );
}

type NitroTracedPackages = Record<string, { versions: Record<string, { files: string[] }> }>;

export type NitroOutputFileTracingContext = {
  options: {
    preset?: string;
    output?: { serverDir?: string };
    traceOpts?: {
      hooks?: { tracedPackages?: (packages: NitroTracedPackages) => void | Promise<void> };
    };
  };
  hooks: { hook(name: "compiled", fn: () => void): unknown };
};

/**
 * Applies the options to a Nitro production build. Nitro bundles the app and
 * copies only the files nf3 traces from its external packages into
 * `<serverDir>/node_modules`, so files a package reads with `fs` are missing.
 * Excluded files are dropped from nf3's packages before it copies them, and
 * included files are copied in once Nitro has written its output.
 */
export function registerNitroOutputFileTracing(
  nitro: NitroOutputFileTracingContext,
  root: string,
  config: OutputFileTracingConfig,
): void {
  if (!hasOutputFileTracingConfig(config) || nitro.options.preset === "nitro-prerender") return;
  let tracing: OutputFileTracing | undefined;
  const resolveTracing = () => (tracing ??= resolveOutputFileTracing(root, config));

  const tracedPackageNames = new Set<string>();
  if (Object.keys(config.outputFileTracingExcludes).length > 0) {
    const traceHooks = ((nitro.options.traceOpts ??= {}).hooks ??= {});
    const appHook = traceHooks.tracedPackages;
    traceHooks.tracedPackages = async (packages) => {
      // Excludes run last, as in Next.js, so files an app hook adds still go.
      await appHook?.(packages);
      const { isExcluded } = resolveTracing();
      const realRoot = fs.realpathSync(root);
      for (const [name, pkg] of Object.entries(packages)) {
        tracedPackageNames.add(name);
        for (const version of Object.values(pkg.versions)) {
          version.files = version.files.filter((file) => {
            const target = outputFileTracingTarget(realRoot, file);
            return target === null || !isExcluded(target);
          });
        }
      }
    };
  }

  nitro.hooks.hook("compiled", () => {
    const serverDir = nitro.options.output?.serverDir;
    if (!serverDir) return;
    const { includes, isExcluded } = resolveTracing();
    // nf3 writes each package's package.json whatever its file list says.
    for (const name of tracedPackageNames) {
      const target = `node_modules/${name}/package.json`;
      if (!isExcluded(target)) continue;
      const packageDir = path.join(serverDir, "node_modules", name);
      fs.rmSync(path.join(serverDir, target), { force: true });
      if (fs.existsSync(packageDir) && fs.readdirSync(packageDir).length === 0) {
        fs.rmSync(packageDir, { recursive: true, force: true });
      }
    }
    copyOutputFileTracingIncludes(serverDir, includes);
  });
}

/** Copies the included files into the output, leaving files already there alone. */
export function copyOutputFileTracingIncludes(
  outputDir: string,
  includes: OutputFileTracingFile[],
): void {
  for (const { source, target } of includes) {
    const destination = path.join(outputDir, target);
    if (fs.existsSync(destination)) continue;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  }
}
