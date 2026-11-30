import fs from "node:fs";
import path, { toSlash } from "pathslash";
import type { Plugin } from "vite";
import type { TsconfigBaseUrlConfig, TsconfigBaseUrlLoad } from "../config/tsconfig-paths.js";

type TsconfigBaseUrlPluginOptions = {
  /**
   * Read the config whose explicit `compilerOptions.baseUrl` Next.js applies,
   * or null before vinext's config hook has run.
   */
  load: () => TsconfigBaseUrlLoad | null;
  /**
   * Re-read the `paths` aliases vinext materialized at startup (which resolve
   * against baseUrl) and report whether they changed.
   */
  pathAliasesChanged: () => boolean;
};

// Non-relative specifiers, as TypeScript resolves them through `baseUrl`:
// anything but absolute paths, `\0` virtual ids, package `#imports`, relative
// `./` / `../` paths, and scheme or drive-letter ids (`node:`, `virtual:`,
// `data:`, `C:/`).
const NON_RELATIVE_SPECIFIER_RE = /^[^/\\\0#]/;
const EXCLUDED_SPECIFIER_RES = [/^\.\.?(?:$|[/\\])/, /^[a-z][\w+.-]*:/i];
const QUERY_OR_HASH_RE = /[?#].*$/;
// `\0` ids and `virtual:` ids, including root-prefixed ones in builds.
const VIRTUAL_IMPORTER_RE = /^\0|(?:^|\/)virtual:/;

function isSourceFileImporter(importer: string): boolean {
  const file = toSlash(importer);
  return (
    path.isAbsolute(file) && !file.includes("/node_modules/") && !VIRTUAL_IMPORTER_RE.test(file)
  );
}

// Whether `node_modules/<package>` (a directory or a workspace symlink) exists
// at or above the importer, so standard resolution would find the package.
function isInstalledPackage(id: string, importer: string): boolean {
  const parts = id.split(/[?#]/, 1)[0].split("/");
  const packageName = id.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  let dir = path.dirname(toSlash(importer));
  while (true) {
    if (fs.existsSync(path.join(dir, "node_modules", packageName))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function isJsonRequest(id: string): boolean {
  return id.replace(QUERY_OR_HASH_RE, "").endsWith(".json");
}

// The entry names directly in baseUrl, lowercased so a case-insensitive file
// system can only add lookups, never skip one.
type BaseUrlEntries = { dir: string; mtimeMs: number; names: Set<string> };

// Reread only when the directory's mtime changes, which adding, removing or
// renaming an entry in it does. The stat comes first, so an entry added while
// the listing is read changes the mtime again and is picked up next time.
function readBaseUrlEntries(dir: string, previous: BaseUrlEntries | null): BaseUrlEntries {
  const mtimeMs = fs.statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? -1;
  if (previous?.dir === dir && previous.mtimeMs === mtimeMs) return previous;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {}
  return { dir, mtimeMs, names: new Set(names.map((name) => name.toLowerCase())) };
}

// `.` or `..` path segments, which `path.join(baseUrl, id)` normalizes away.
const DOT_SEGMENT_RE = /(?:^|\/)\.\.?(?:\/|$)/;

// The TypeScript sources Vite tries for a written JavaScript extension before
// `resolve.extensions`, whatever that list holds (vite `tryCleanFsResolve`).
const JS_TO_TS_EXTENSIONS: Record<string, readonly string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

// Whether `id` can name a file or directory under baseUrl: its first segment
// is an entry there or, for a single-segment id, a file with a resolve
// extension is (also with the id's own extension swapped, as Vite resolves
// `constants.js` to `constants.ts`). Ids with `.`/`..` segments always get the
// lookup. This is far cheaper than a resolve through every plugin for each
// bare import that isn't under baseUrl (`react`, `next/link`, ...).
function mayResolveUnderBaseUrl(
  names: ReadonlySet<string>,
  id: string,
  extensions: readonly string[],
): boolean {
  const request = id.replace(QUERY_OR_HASH_RE, "").toLowerCase();
  if (DOT_SEGMENT_RE.test(request)) return true;
  const slash = request.indexOf("/");
  if (names.has(slash === -1 ? request : request.slice(0, slash))) return true;
  if (slash !== -1) return false;
  const dot = request.lastIndexOf(".");
  if (dot <= 0) return extensions.some((ext) => names.has(request + ext.toLowerCase()));
  const stem = request.slice(0, dot);
  const candidates = [
    ...extensions.flatMap((ext) => [request + ext, stem + ext]),
    ...(JS_TO_TS_EXTENSIONS[request.slice(dot)] ?? []).map((ext) => stem + ext),
  ];
  return candidates.some((candidate) => names.has(candidate.toLowerCase()));
}

function sameBaseUrlConfig(
  a: TsconfigBaseUrlConfig | null,
  b: TsconfigBaseUrlConfig | null,
): boolean {
  return a?.configPath === b?.configPath && a?.baseUrl === b?.baseUrl;
}

/**
 * Resolve bare imports against an explicit tsconfig/jsconfig `baseUrl` that
 * Vite's native resolver doesn't read: `jsconfig.json` (Vite only discovers
 * `tsconfig.json`) and a custom `typescript.tsconfigPath` (native discovery is
 * off then).
 *
 * Like Turbopack (turbopack-resolve/src/typescript.rs
 * `apply_tsconfig_resolve_options`), `baseUrl` is tried before `node_modules`
 * and never applies to `.json` requests. Requests from `node_modules` keep
 * standard resolution, like tsconfig `paths` in Next.js webpack.
 */
export function createTsconfigBaseUrlPlugin(options: TsconfigBaseUrlPluginOptions): Plugin {
  // The baseUrl to apply, or null when Vite's native resolve.tsconfigPaths
  // already reads the config that sets it (or none does).
  let baseUrl: string | null = null;
  let loaded: TsconfigBaseUrlLoad | null = null;
  let baseUrlEntries: BaseUrlEntries | null = null;
  return {
    name: "vinext:tsconfig-base-url",
    enforce: "pre",
    // Decided from the final config: any plugin's config hook can set Vite's
    // top-level `tsconfig` (the file the native resolver reads, else it
    // discovers tsconfig.json) or `resolve.tsconfigPaths`.
    configResolved(config) {
      loaded = options.load();
      const baseUrlConfig = loaded?.config ?? null;
      const nativeConfigPath = config.tsconfig
        ? toSlash(config.tsconfig)
        : path.join(toSlash(config.root), "tsconfig.json");
      const nativeReadsBaseUrlConfig =
        config.resolve.tsconfigPaths === true && baseUrlConfig?.configPath === nativeConfigPath;
      baseUrl = baseUrlConfig && !nativeReadsBaseUrlConfig ? baseUrlConfig.baseUrl : null;
    },
    // Vite decides this after configResolved. Without a baseUrl to apply, the
    // resolver stays out of every environment, so builds don't pay a hook call
    // per bare import. configureServer is a server hook, so dev still watches
    // the configs for a baseUrl being added.
    applyToEnvironment: () => baseUrl !== null,
    // vinext derives `baseUrl` and the `paths` aliases (which resolve against
    // it) at startup, and Vite only refreshes its own cache for
    // `tsconfig.json`. When an edit to a candidate config or one it extends
    // changes the selected baseUrl or the aliases, restart the server so all
    // of them are read again.
    configureServer(server) {
      const watched = new Set(loaded?.watchFiles);
      server.watcher.add([...watched]);
      // Chokidar reports paths relative to a configured `server.watch.cwd`.
      const watchCwd = server.config.server.watch?.cwd;
      const onConfigFileEvent = (file: string) => {
        const absoluteFile = watchCwd
          ? path.resolve(toSlash(watchCwd), toSlash(file))
          : toSlash(file);
        if (!watched.has(absoluteFile)) return;
        const next = options.load();
        const added = (next?.watchFiles ?? []).filter((watchFile) => !watched.has(watchFile));
        for (const watchFile of added) watched.add(watchFile);
        if (added.length > 0) server.watcher.add(added);
        const aliasesChanged = options.pathAliasesChanged();
        if (!aliasesChanged && sameBaseUrlConfig(loaded?.config ?? null, next?.config ?? null)) {
          return;
        }
        loaded = next;
        server.config.logger.info(`${path.basename(file)} changed, restarting server...`, {
          clear: server.config.clearScreen,
          timestamp: true,
        });
        void server.restart();
      };
      server.watcher.on("add", onConfigFileEvent);
      server.watcher.on("change", onConfigFileEvent);
      server.watcher.on("unlink", onConfigFileEvent);
    },
    resolveId: {
      filter: { id: { include: NON_RELATIVE_SPECIFIER_RE, exclude: EXCLUDED_SPECIFIER_RES } },
      async handler(id, importer, resolveOptions) {
        if (!baseUrl || !importer || isJsonRequest(id)) return null;
        // Like Vite's native resolve.tsconfigPaths, only source files on disk
        // get baseUrl: not dependencies or virtual modules (vinext's generated
        // entries import `react` and the like).
        if (!isSourceFileImporter(importer)) return null;
        baseUrlEntries = readBaseUrlEntries(baseUrl, baseUrlEntries);
        const { extensions } = this.environment.config.resolve;
        if (!mayResolveUnderBaseUrl(baseUrlEntries.names, id, extensions)) return null;
        const options = { ...resolveOptions, skipSelf: true };
        const resolved = await this.resolve(path.join(baseUrl, id), importer, options);
        // No file under baseUrl: standard resolution proceeds untouched.
        if (!resolved || resolved.external || isJsonRequest(resolved.id)) return null;
        // baseUrl takes precedence over an installed package of that name, so
        // package resolution (and its errors, such as an unexported subpath)
        // never runs for it.
        if (isInstalledPackage(id, importer)) return resolved;
        // Like Vite's native resolve.tsconfigPaths, other resolvers (later pre
        // plugins, virtual modules) claim the bare id first, and their errors
        // propagate.
        const standard = await this.resolve(id, importer, options);
        return standard && !standard.external ? standard : resolved;
      },
    },
  };
}
