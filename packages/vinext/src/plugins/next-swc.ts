/**
 * Loads the SWC transform of the project's installed `next` package, so
 * transforms Next.js implements in SWC (styled-jsx, `compiler.emotion`) run
 * with exactly the compiler that version of Next.js uses.
 */
import { createRequire } from "node:module";
import path, { toSlash } from "pathslash";
import { pathToFileURL } from "node:url";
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
  importModule: (url: string) => Promise<NextSwcModule> = (url) => import(url),
): NextSwcLoader {
  let projectRoot = initialProjectRoot;
  let nextPackageJson: string | null | undefined;
  let nextRequire: NodeJS.Require | null | undefined;
  let compilerPromise: Promise<NextSwcModule> | null = null;

  const loader: NextSwcLoader = {
    setProjectRoot(root) {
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
  };
  return loader;
}

export function swcParserOptions(id: string): Record<string, unknown> {
  const extension = path.extname(stripViteModuleQuery(id));
  if (extension === ".ts" || extension === ".tsx") {
    return { syntax: "typescript", tsx: extension === ".tsx", decorators: true };
  }
  return { syntax: "ecmascript", jsx: true };
}

/**
 * Options for Next.js's SWC `transform`, matching the CSS-in-JS and JSX
 * settings Next.js passes (packages/next/src/build/swc/options.ts). styled-jsx
 * is always on, as in Next.js, and does nothing to a module without it.
 */
export function nextSwcTransformOptions(options: {
  id: string;
  development: boolean;
  /** JSX runtime package; Next.js's default is `react`. */
  importSource?: string;
  /** Resolved `compiler.emotion` options (see `resolveEmotionSwcOptions`). */
  emotion?: Record<string, unknown> | null;
}): Record<string, unknown> {
  return {
    filename: stripViteModuleQuery(options.id),
    sourceMaps: true,
    module: { type: "es6" },
    styledJsx: { useLightningcss: false },
    ...(options.emotion ? { emotion: options.emotion } : {}),
    // Next.js's transform otherwise removes a page's data functions
    // (getServerSideProps, getStaticProps), which only its client
    // bundles do. vinext strips them from client modules itself.
    disableNextSsg: true,
    jsc: {
      parser: swcParserOptions(options.id),
      transform: {
        react: {
          runtime: "automatic",
          ...(options.importSource ? { importSource: options.importSource } : {}),
          development: options.development,
          useBuiltins: true,
        },
        optimizer: { simplify: false },
      },
    },
  };
}
