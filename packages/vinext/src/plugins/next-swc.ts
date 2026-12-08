/**
 * Loads the SWC transform of the project's installed `next` package, so
 * transforms Next.js implements in SWC (styled-jsx, `compiler.emotion`) run
 * with exactly the compiler that version of Next.js uses.
 */
import { createRequire } from "node:module";
import path, { toSlash } from "pathslash";
import { pathToFileURL } from "node:url";
import { loadNextTsconfig, type SwcCompilerOptions } from "../config/tsconfig-paths.js";
import { stripViteModuleQuery } from "../utils/path.js";

export type NextSwcModule = {
  loadBindings(): Promise<unknown>;
  transform(
    source: string,
    options: Record<string, unknown>,
  ): Promise<{ code: string; map?: string }>;
};

export type NextSwcLoader = {
  /** Point the loader at another project root (from `configResolved`). */
  setProjectRoot(projectRoot: string): void;
  getProjectRoot(): string;
  /** `require` rooted at the installed `next` package, or null without one. */
  getNextRequire(): NodeJS.Require | null;
  getNextPackageJson(): string | null;
  /** The installed Next.js SWC module, with its bindings loaded. */
  getCompiler(feature: string): Promise<NextSwcModule>;
  /** The tsconfig/jsconfig options Next.js passes to SWC, read on first use. */
  getCompilerOptions(): SwcCompilerOptions;
};

function createProjectRequire(projectRoot: string) {
  return createRequire(path.join(projectRoot, "package.json"));
}

function resolveNextPackageJson(projectRoot: string): string | null {
  try {
    return toSlash(createProjectRequire(projectRoot).resolve("next/package.json"));
  } catch {
    return null;
  }
}

export function createNextSwcLoader(
  initialProjectRoot: string,
  options: {
    importModule?: (url: string) => Promise<NextSwcModule>;
    /** Next.js `typescript.tsconfigPath`, read like `loadJsConfig` does. */
    getTsconfigPath?: () => string | undefined;
  } = {},
): NextSwcLoader {
  const importModule = options.importModule ?? ((url: string) => import(url));
  let projectRoot = initialProjectRoot;
  let nextPackageJson: string | null | undefined;
  let nextRequire: NodeJS.Require | null | undefined;
  let compilerPromise: Promise<NextSwcModule> | null = null;
  let compilerOptions: SwcCompilerOptions | undefined;

  const loader: NextSwcLoader = {
    setProjectRoot(root) {
      // Re-read the tsconfig options on every (re)start: a dev restart for a
      // tsconfig change reuses this loader when the Vite config is inline.
      compilerOptions = undefined;
      if (root === projectRoot) return;
      projectRoot = root;
      nextPackageJson = undefined;
      nextRequire = undefined;
      compilerPromise = null;
    },
    getProjectRoot: () => projectRoot,
    getNextPackageJson() {
      if (nextPackageJson === undefined) nextPackageJson = resolveNextPackageJson(projectRoot);
      return nextPackageJson;
    },
    getNextRequire() {
      if (nextRequire === undefined) {
        const packageJson = loader.getNextPackageJson();
        nextRequire = packageJson ? createRequire(packageJson) : null;
      }
      return nextRequire;
    },
    getCompiler(feature) {
      if (!compilerPromise) {
        const requireFromNext = loader.getNextRequire();
        if (!requireFromNext) {
          return Promise.reject(
            new Error(
              `[vinext] ${feature} requires an installed next package so vinext can use its matching compiler.`,
            ),
          );
        }
        const compilerPath = requireFromNext.resolve("next/dist/build/swc");
        compilerPromise = importModule(pathToFileURL(compilerPath).href).then(async (compiler) => {
          await compiler.loadBindings();
          return compiler;
        });
      }
      return compilerPromise;
    },
    getCompilerOptions() {
      // The config Next.js reads them from (`loadNextTsconfig`, as for
      // tsconfig paths): `typescript.tsconfigPath`, else tsconfig/jsconfig.
      compilerOptions ??= loadNextTsconfig(
        projectRoot,
        options.getTsconfigPath?.(),
      ).swcCompilerOptions;
      return compilerOptions;
    },
  };
  return loader;
}

const TYPESCRIPT_FILE_RE = /\.(?:[cm]?ts|tsx)$/;

/** Next.js's `getParserOptions` (packages/next/src/build/swc/options.ts). */
function swcParserOptions(filename: string, decorators: boolean): Record<string, unknown> {
  const typescript = TYPESCRIPT_FILE_RE.test(filename);
  return {
    syntax: typescript ? "typescript" : "ecmascript",
    dynamicImport: true,
    decorators,
    // Like Turbopack and Vite, TypeScript parses JSX only in `.tsx`, so `.mts`
    // and `.cts` keep generic arrow functions (Next's webpack loader enables
    // it for every TypeScript extension but `.ts`).
    [typescript ? "tsx" : "jsx"]: typescript ? filename.endsWith(".tsx") : true,
    importAssertions: true,
  };
}

/**
 * Options for Next.js's SWC `transform`, matching the CSS-in-JS, JSX and
 * TypeScript settings Next.js passes (`getBaseSWCOptions` in
 * packages/next/src/build/swc/options.ts). styled-jsx is always on, as in
 * Next.js, and does nothing to a module without it.
 */
export function nextSwcTransformOptions(options: {
  id: string;
  development: boolean;
  /** tsconfig/jsconfig options (see `NextSwcLoader.getCompilerOptions`). */
  compilerOptions: SwcCompilerOptions;
  /** JSX runtime when tsconfig sets none; Next.js's default is `react`. */
  importSource?: string;
  /** Resolved `compiler.emotion` options (see `resolveEmotionSwcOptions`). */
  emotion?: Record<string, unknown> | null;
  /**
   * Resolved `experimental.swcPlugins` (see `resolveSwcPlugins` in
   * plugins/swc-plugins.ts), passed as `jsc.experimental.plugins` like
   * Next.js's `getBaseSWCOptions` (build/swc/options.ts:118-139).
   */
  plugins?: Array<[string, unknown]>;
  /**
   * Where SWC caches the plugins' compiled Wasm modules, like Next.js's
   * `jsc.experimental.cacheRoot` (build/swc/options.ts:139), which is
   * `<distDir>/cache/swc` (build/webpack-config.ts:549). Without it, SWC
   * writes the cache to `.swc/` in the process's working directory.
   */
  pluginsCacheRoot?: string;
}): Record<string, unknown> {
  const filename = stripViteModuleQuery(options.id);
  const { compilerOptions } = options;
  const decorators = Boolean(compilerOptions.experimentalDecorators);
  const importSource = compilerOptions.jsxImportSource ?? options.importSource;
  return {
    filename,
    sourceMaps: true,
    styledJsx: { useLightningcss: false },
    ...(options.emotion ? { emotion: options.emotion } : {}),
    // Next's SWC transform runs its `next_ssg` pass unless this is set,
    // which deletes `getServerSideProps`/`getStaticProps` from the module:
    // every styled-jsx page then rendered without its props. Next.js sets it
    // for server compiles; vinext's own strip-server-exports plugin already
    // owns client-side stripping.
    disableNextSsg: true,
    // SWC hands Wasm plugins this as their `Env` context. SWC defaults it to
    // NODE_ENV, which `next dev`/`next build` set; vinext states it, since a
    // build can run in a process whose NODE_ENV says otherwise.
    ...(options.plugins?.length
      ? { envName: options.development ? "development" : "production" }
      : {}),
    jsc: {
      // SWC lowers syntax to ES5 by default. Next.js compiles for its browser
      // and Node.js targets; here Vite's `build.target` lowers syntax after.
      target: "esnext",
      parser: swcParserOptions(filename, decorators),
      // Next.js keeps import attributes too (`getBaseSWCOptions`), but emits
      // them as `assert`, which Node.js 22 no longer parses; keep `with`.
      experimental: {
        keepImportAttributes: true,
        ...(options.plugins?.length
          ? {
              plugins: options.plugins,
              ...(options.pluginsCacheRoot ? { cacheRoot: options.pluginsCacheRoot } : {}),
            }
          : {}),
      },
      transform: {
        legacyDecorator: decorators,
        decoratorMetadata: Boolean(compilerOptions.emitDecoratorMetadata),
        useDefineForClassFields: Boolean(compilerOptions.useDefineForClassFields),
        react: {
          runtime: "automatic",
          ...(importSource ? { importSource } : {}),
          development: options.development,
          useBuiltins: true,
        },
        optimizer: { simplify: false },
      },
    },
  };
}
