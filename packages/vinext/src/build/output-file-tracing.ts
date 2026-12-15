/**
 * `outputFileTracingIncludes` / `outputFileTracingExcludes` for the server
 * outputs that ship files from disk: Nitro's `.output/server` and
 * `output: "standalone"`.
 *
 * Next.js adds each include glob (relative to the project root) to the trace
 * of every route its key matches, and drops the traced modules each exclude
 * glob matches. Turbopack, Next.js's default bundler, adds the includes after
 * the excludes ran, so an included file ships even when an exclude matches it
 * (crates/next-api/src/nft.rs, nft_json.rs). vinext builds one server
 * for every route, so the route keys can't narrow what that server ships:
 * every key's includes go into the whole output. An exclude keyed to some
 * routes would drop files the other routes still need, so only excludes every
 * route gets apply.
 */
import fs from "node:fs";
import path, { toSlash } from "pathslash";

type OutputFileTracingConfig = {
  outputFileTracingIncludes: Record<string, string[]>;
  outputFileTracingExcludes: Record<string, string[]>;
};

export type OutputFileTracingFile = {
  /** The file on disk, or for a link, the link. */
  source: string;
  /** Its path in the server output, relative to the output's root. */
  target: string;
  /** For a link: what it points to, relative to its directory in the output. */
  symlink?: string;
};

export type OutputFileTracing = {
  /**
   * Included files and links. Excludes don't apply to them: Turbopack adds the
   * includes to a route's trace after it traced the modules, and applies the
   * excludes only to the traced modules (crates/next-api/src/nft_json.rs).
   */
  includes: OutputFileTracingFile[];
  /** Whether the traced file at this output-relative path is excluded. */
  isExcluded: (target: string) => boolean;
};

function globsOf(record: Record<string, string[]>): string[] {
  return [...new Set(Object.values(record).flat())];
}

/**
 * Keys that match every trace Next.js copies into its server output: each
 * route (`picomatch(key, { dot: true, contains: true })`, checked against `/`,
 * nested and dynamic routes) and the shared `next-server` and
 * `instrumentation` traces. vinext's one server holds all of them. `/`, `/**`
 * and `*` + `/**` match every route but not the shared traces, and `/*` misses
 * the `/` route.
 */
const EVERY_ROUTE_KEYS: ReadonlySet<string> = new Set(["*", "**", "**/*"]);

function keyAppliesToEveryRoute(key: string): boolean {
  return EVERY_ROUTE_KEYS.has(key);
}

function sharedExcludeGlobs(excludes: Record<string, string[]>): string[] {
  const routeKeys = Object.keys(excludes).filter((key) => !keyAppliesToEveryRoute(key));
  if (routeKeys.length > 0) {
    console.warn(
      `[vinext] outputFileTracingExcludes for ${routeKeys.map((key) => JSON.stringify(key)).join(", ")} ` +
        "are ignored: vinext builds one server for every route, so it can't leave files out for some routes only. " +
        'Key the excludes with "*" to leave them out of the whole server.',
    );
  }
  return globsOf(
    Object.fromEntries(Object.entries(excludes).filter(([key]) => keyAppliesToEveryRoute(key))),
  );
}

/** A path's relative path from the root, when it's below the root. */
function relativeBelow(root: string, filePath: string): string | null {
  const relative = path.relative(root, toSlash(filePath));
  const below = !(
    relative === "" ||
    relative === ".." ||
    relative.startsWith("../") ||
    path.isAbsolute(relative)
  );
  return below ? relative : null;
}

/**
 * Where a file goes in a server output: a package file under
 * `node_modules/<name>/` (the output's packages are flat, as Nitro's and the
 * standalone copy lay them out), any other file at its path from the project
 * root. Files outside the project root that aren't in a package have no place
 * in the output.
 */
function outputFileTracingTarget(root: string, filePath: string): string | null {
  const relative = relativeBelow(root, filePath);
  // Below the root, only its own path can place a package file: the root
  // itself may sit under a node_modules directory.
  const placed = relative !== null ? `/${relative}` : toSlash(filePath);
  const index = placed.lastIndexOf("/node_modules/");
  if (index !== -1) {
    const subpath = placed.slice(index + "/node_modules/".length);
    const segments = subpath.split("/");
    const nameLength = segments[0]?.startsWith("@") ? 2 : 1;
    if (segments.length > nameLength) return `node_modules/${subpath}`;
  }
  return relative;
}

type MatchedFile = { matched: string; source: string };

type IncludeWalk = {
  /** The project root as given, and its real path. */
  roots: readonly [string, string];
  isInOutput: (file: string) => boolean;
  /**
   * Paths already visited, from any glob: a broad glob also matches every
   * directory above a file, and each is walked only once.
   */
  visited: Set<string>;
  /** Project links already kept. */
  keptLinks: Set<string>;
  /** Directories with the project links above them resolved, by matched path. */
  resolvedDirs: Map<string, string>;
  file: (file: MatchedFile) => void;
  link: (link: OutputFileTracingFile) => void;
};

/**
 * A path's place in the output when it's a project path that can hold a link:
 * below the root, and not in a package. The output's packages are copied flat
 * and dereferenced, so a link into or inside one has nothing to point at. A
 * link may point at the root itself, `.`.
 */
function projectPath(
  walk: IncludeWalk,
  filePath: string,
  { root = false }: { root?: boolean } = {},
): string | null {
  for (const projectRoot of walk.roots) {
    if (root && path.resolve(filePath) === projectRoot) return ".";
    const relative = relativeBelow(projectRoot, filePath);
    if (relative !== null) return relative.split("/").includes("node_modules") ? null : relative;
  }
  return null;
}

/** A path below the real root at its place below the root as given. */
function belowGivenRoot(walk: IncludeWalk, filePath: string): string {
  const [givenRoot, realRoot] = walk.roots;
  if (filePath === givenRoot || relativeBelow(givenRoot, filePath) !== null) return filePath;
  if (filePath === realRoot) return givenRoot;
  const relative = relativeBelow(realRoot, filePath);
  return relative === null ? filePath : path.join(givenRoot, relative);
}

/**
 * Keeps a project link as a link, as Turbopack does: a match is traced as
 * every link on the way to it plus its real path (`get_glob_includes` in
 * crates/next-api/src/nft.rs, with `realpath_with_links` in
 * turbopack/crates/turbo-tasks-fs/src/path.rs). Each link of a chain is kept,
 * pointing at the next one, and the links are kept when the chain dangles or
 * loops too. Returns the path the link leads to, null when it leads nowhere,
 * or undefined when the path isn't a project link into the project.
 */
function keepLink(
  walk: IncludeWalk,
  linkPath: string,
  /** The links of the chain so far, to stop at a loop. */
  chain: Set<string> = new Set(),
): string | null | undefined {
  let linkContent: string;
  try {
    if (!fs.lstatSync(linkPath).isSymbolicLink()) return undefined;
    linkContent = fs.readlinkSync(linkPath);
  } catch {
    return undefined;
  }
  const target = projectPath(walk, linkPath);
  if (target === null) return undefined;
  if (chain.has(linkPath)) return null;
  // The link points at its own target, joined to its directory as written,
  // as Turbopack records it (`read_link`'s resolved target, which
  // `FileSource` turns into the link's redirect in
  // turbopack/crates/turbopack-core/src/file_source.rs). The links in that
  // target are resolved only to walk on.
  const linked = belowGivenRoot(
    walk,
    path.resolve(path.dirname(linkPath), toSlash(linkContent)),
  );
  const linkedPlace = projectPath(walk, linked, { root: true });
  if (linkedPlace === null) return undefined;
  const next = resolveLinksAbove(walk, linked);
  let real: string | undefined;
  try {
    real = fs.realpathSync(next);
  } catch {}
  if (walk.isInOutput(toSlash(next)) || (real !== undefined && walk.isInOutput(toSlash(real)))) {
    return undefined;
  }
  if (!walk.keptLinks.has(linkPath)) {
    walk.keptLinks.add(linkPath);
    walk.link({
      source: linkPath,
      target,
      symlink: path.relative(path.dirname(target), linkedPlace) || ".",
    });
  }
  chain.add(linkPath);
  const further = keepLink(walk, next, chain);
  if (further !== undefined) return further;
  return real === undefined ? null : next;
}

/** A matched path with each project link in the directories above it kept. */
function resolveLinksAbove(walk: IncludeWalk, matched: string): string {
  const resolveDir = (dir: string): string => {
    if (relativeBelow(walk.roots[0], dir) === null) return dir;
    let resolved = walk.resolvedDirs.get(dir);
    if (resolved === undefined) {
      const logical = path.join(resolveDir(path.dirname(dir)), path.basename(dir));
      // A link pointing below itself comes back here while it's resolved.
      walk.resolvedDirs.set(dir, logical);
      resolved = keepLink(walk, logical) ?? logical;
      walk.resolvedDirs.set(dir, resolved);
    }
    return resolved;
  };
  return path.join(resolveDir(path.dirname(matched)), path.basename(matched));
}

/**
 * Visits the files at an include match: the file itself, or every file below
 * a matched directory, links included. Turbopack matches each include glob and
 * `<glob>/**` (`include_glob_pattern` in crates/next-api/src/nft.rs).
 */
function visitFilesAt(
  walk: IncludeWalk,
  matched: string,
  /** Real paths of the directories above, to stop at a link cycle. */
  ancestors: ReadonlySet<string> = new Set(),
): void {
  if (walk.visited.has(matched) || walk.isInOutput(toSlash(matched))) return;
  // A project link ships as a link, and what it points to at its real path.
  // A link that dangles or loops still ships.
  const linked = keepLink(walk, matched);
  if (linked !== undefined) {
    walk.visited.add(matched);
    if (linked !== null) visitFilesAt(walk, linked, ancestors);
    return;
  }
  let source: string;
  let stats: fs.Stats;
  try {
    source = fs.realpathSync(matched);
    stats = fs.statSync(source);
  } catch {
    return;
  }
  if (walk.isInOutput(toSlash(source))) return;
  if (stats.isFile()) {
    walk.visited.add(matched);
    walk.file({ matched, source });
    return;
  }
  // A link this walk stops at as a cycle stays open to a glob matching it.
  if (!stats.isDirectory() || ancestors.has(source)) return;
  walk.visited.add(matched);
  // A package directory reached through a link and at its own path ships at
  // both, as the output's packages are copied dereferenced.
  const below = new Set(ancestors).add(source);
  for (const name of fs.readdirSync(source).sort()) {
    visitFilesAt(walk, path.join(matched, name), below);
  }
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
  /**
   * The directories of the output being assembled. Next.js resolves includes
   * before it writes its output, so they never match it; skip matches inside
   * them the same way.
   */
  outputDirs: readonly string[] = [],
): OutputFileTracing {
  // On Windows, realpathSync returns backslashes and pathslash forward slashes.
  const realRoot = toSlash(fs.realpathSync(root));
  const skippedDirs = outputDirs.flatMap((dir) => {
    const resolved = path.resolve(dir);
    return fs.existsSync(resolved) ? [resolved, toSlash(fs.realpathSync(resolved))] : [resolved];
  });
  const isInOutput = (file: string) =>
    skippedDirs.some((dir) => file === dir || file.startsWith(`${dir}/`));
  const isExcluded = createExcludeMatcher(
    realRoot,
    sharedExcludeGlobs(config.outputFileTracingExcludes),
  );
  const includes = new Map<string, OutputFileTracingFile>();
  const resolvedRoot = path.resolve(root);
  const walk: IncludeWalk = {
    roots: [resolvedRoot, realRoot],
    isInOutput,
    visited: new Set(),
    keptLinks: new Set(),
    resolvedDirs: new Map(),
    // The matched path places the file, as Next.js keeps it in the trace: a
    // workspace package linked into node_modules resolves outside the root.
    // The real path covers a match through a link to elsewhere in the root.
    file: ({ matched, source }) => {
      const target =
        outputFileTracingTarget(resolvedRoot, matched) ?? outputFileTracingTarget(realRoot, source);
      if (target !== null && !includes.has(target)) includes.set(target, { source, target });
    },
    link: (link) => {
      if (!includes.has(link.target)) includes.set(link.target, link);
    },
  };
  for (const glob of globsOf(config.outputFileTracingIncludes)) {
    for (const match of fs.globSync(toSlash(glob), { cwd: root })) {
      visitFilesAt(walk, resolveLinksAbove(walk, path.resolve(root, match)));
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
    dev?: boolean;
    node?: boolean;
    static?: boolean;
    preset?: string;
    buildDir?: string;
    output?: { dir?: string; serverDir?: string; publicDir?: string };
    traceOpts?: {
      hooks?: { tracedPackages?: (packages: NitroTracedPackages) => void | Promise<void> };
    };
  };
};

/**
 * Applies the options to a Nitro production build of a Node server. Nitro
 * bundles the app and copies only the files nf3 traces from its external
 * packages into `<serverDir>/node_modules`, so files a package reads with `fs`
 * are missing. Excluded files are dropped from nf3's packages before it copies
 * them. The returned step copies the included files in, and must run once
 * Nitro's server build has written its output, before Nitro's `compiled`
 * hooks: presets such as Vercel's copy the server directory from there.
 */
export function registerNitroOutputFileTracing(
  nitro: NitroOutputFileTracingContext,
  root: string,
  config: OutputFileTracingConfig,
): (() => void) | undefined {
  const { options } = nitro;
  if (
    !hasOutputFileTracingConfig(config) ||
    options.dev ||
    options.node === false ||
    options.static ||
    options.preset === "nitro-prerender"
  ) {
    return undefined;
  }
  let tracing: OutputFileTracing | undefined;
  const resolveTracing = () =>
    (tracing ??= resolveOutputFileTracing(
      root,
      config,
      // Nitro resolves these separately: serverDir and publicDir needn't be
      // inside dir, and the client assets are in publicDir by now. Nitro has
      // written its build directory by now too.
      [
        options.output?.dir,
        options.output?.serverDir,
        options.output?.publicDir,
        options.buildDir,
      ].flatMap((dir) => (dir === undefined ? [] : [path.resolve(root, dir)])),
    ));

  const tracedVersions = new Map<string, string[]>();
  if (Object.keys(config.outputFileTracingExcludes).length > 0) {
    const traceHooks = ((nitro.options.traceOpts ??= {}).hooks ??= {});
    const appHook = traceHooks.tracedPackages;
    traceHooks.tracedPackages = async (packages) => {
      // Excludes run last, as in Next.js, so files an app hook adds still go.
      await appHook?.(packages);
      const { isExcluded } = resolveTracing();
      const realRoot = toSlash(fs.realpathSync(root));
      for (const [name, pkg] of Object.entries(packages)) {
        tracedVersions.set(name, Object.keys(pkg.versions));
        for (const version of Object.values(pkg.versions)) {
          version.files = version.files.filter((file) => {
            const target = outputFileTracingTarget(realRoot, file);
            return target === null || !isExcluded(target);
          });
        }
      }
    };
  }

  return () => {
    const serverDir = options.output?.serverDir;
    if (!serverDir) return;
    const { includes, isExcluded } = resolveTracing();
    // nf3 writes each package's package.json whatever its file list says: at
    // node_modules/<name>, or for a package traced at several versions, at
    // node_modules/.nf3/<name>@<version>, which node_modules/<name> links to.
    for (const [name, versions] of tracedVersions) {
      if (!isExcluded(`node_modules/${name}/package.json`)) continue;
      if (versions.length > 1) {
        for (const version of versions) {
          fs.rmSync(
            path.join(serverDir, "node_modules/.nf3", `${name}@${version}`, "package.json"),
            {
              force: true,
            },
          );
        }
        continue;
      }
      const packageDir = path.join(serverDir, "node_modules", name);
      fs.rmSync(path.join(packageDir, "package.json"), { force: true });
      if (fs.existsSync(packageDir) && fs.readdirSync(packageDir).length === 0) {
        fs.rmSync(packageDir, { recursive: true, force: true });
      }
    }
    copyOutputFileTracingIncludes(serverDir, includes);
  };
}

/**
 * Creates a link in the output, as Next.js's standalone copy does
 * (`createTracedSymlink` in packages/next/src/build/utils.ts): Windows needs
 * the target's type, and without the privilege for links a junction.
 */
function createSymlink(target: string, linkPath: string, sourcePath: string): void {
  let isDirectory = false;
  if (process.platform === "win32") {
    try {
      isDirectory = fs.statSync(sourcePath).isDirectory();
    } catch {}
  }
  try {
    fs.symlinkSync(target, linkPath, isDirectory ? "dir" : "file");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && code === "EPERM" && isDirectory) {
      fs.symlinkSync(path.resolve(path.dirname(linkPath), target), linkPath, "junction");
    } else if (code !== "EEXIST") {
      throw error;
    }
  }
}

/** Copies the included files and links into the output, leaving paths already there alone. */
export function copyOutputFileTracingIncludes(
  outputDir: string,
  includes: OutputFileTracingFile[],
): void {
  for (const { source, target, symlink } of includes) {
    const destination = path.join(outputDir, target);
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) continue;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (symlink !== undefined) createSymlink(symlink, destination, source);
    else fs.copyFileSync(source, destination);
  }
}
