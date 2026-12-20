import { describe, it, expect, vi } from "vite-plus/test";
import { createBuilder, createLogger, createServer, type ViteDevServer } from "vite-plus";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fsPromises, {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";
import vinext from "../packages/vinext/src/index.js";
import {
  loadNextConfig,
  loadProjectConfig,
  PHASE_PRODUCTION_BUILD,
  resolveNextConfig,
} from "../packages/vinext/src/config/next-config.js";
import { VINEXT_BUILD_LIFECYCLE_CONFIG } from "../packages/vinext/src/build/lifecycle.js";
import { unloadDotenv } from "../packages/vinext/src/config/dotenv.js";
import { generateRouteTypes, resolveProjectRouteDirs } from "../packages/vinext/src/typegen.js";
import { toSlash } from "pathslash";
import { createIsolatedFixture, PAGES_FIXTURE_DIR, startFixtureServer } from "./helpers.js";

const EMPTY_PAGE = "export default function Page() { return null; }\n";
const EMPTY_LAYOUT = "export default function Layout({ children }: any) { return children; }\n";
const EMPTY_ROUTE = "export async function GET() { return Response.json({ ok: true }); }\n";

async function withTempProject<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(path.join(os.tmpdir(), "vinext-typegen-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

async function writeProjectFile(root: string, relPath: string, content: string): Promise<void> {
  const fullPath = path.join(root, relPath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content);
}

async function readPackageVersion(packageJsonPath: string): Promise<string> {
  const { version } = JSON.parse(await readFile(packageJsonPath, "utf8"));
  if (typeof version !== "string") {
    throw new Error(`Missing version in ${packageJsonPath}`);
  }
  return version;
}

async function linkPackage(root: string, packageName: string): Promise<void> {
  const workspacePackages: Record<string, string> = {
    vinext: "../packages/vinext/package.json",
    "@vinext/types": "../packages/types/package.json",
  };
  const packageJsonPath = workspacePackages[packageName]
    ? fileURLToPath(new URL(workspacePackages[packageName], import.meta.url))
    : fileURLToPath(import.meta.resolve(`${packageName}/package.json`));
  const target = path.dirname(packageJsonPath);
  const linkPath = path.join(root, "node_modules", packageName);
  await mkdir(path.dirname(linkPath), { recursive: true });
  await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

function runCommand(command: string, args: string[], cwd: string): void {
  let executable = command;
  let commandArgs = args;
  if (process.platform === "win32" && command === "pnpm") {
    executable = process.env.ComSpec ?? "cmd.exe";
    commandArgs = ["/d", "/s", "/c", command, ...args];
  }

  const result = spawnSync(executable, commandArgs, {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, CI: "false" },
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed:\n${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
  }
}

async function typecheckConsumer(root: string, withNext: boolean): Promise<string> {
  await writeProjectFile(
    root,
    "package.json",
    JSON.stringify({
      private: true,
      dependencies: withNext ? { vinext: "*", next: "*" } : { vinext: "*" },
    }),
  );
  for (const packageName of [
    "vinext",
    "@vinext/types",
    "react",
    "vite",
    "@types/node",
    "@types/react",
  ]) {
    await linkPackage(root, packageName);
  }
  if (withNext) await linkPackage(root, "next");

  const unsupportedRootValueImport = withNext
    ? ""
    : `import next from "next";\n// @ts-expect-error vinext does not implement Next.js's bare runtime entry.\nnext();\n`;
  await writeProjectFile(
    root,
    "app/page.ts",
    `import type { Metadata, NextConfig, Route } from "next";
import type { ImageProps } from "next/image";
import type { LinkProps } from "next/link";
import getConfig from "next/config";
import { Inter } from "next/font/google";
import { useRouter, useSearchParams } from "next/navigation";
import { useReportWebVitals } from "next/web-vitals";
import icon from "./icon.png";
${unsupportedRootValueImport}

const metadata: Metadata = { title: "vinext" };
const config: NextConfig = { reactStrictMode: true };
const route: Route = "/";
const image: ImageProps = { src: icon, alt: "icon" };
const link: LinkProps = { href: route };
const font = Inter({ subsets: ["latin"] });
type Router = ReturnType<typeof useRouter>;
declare const router: Router;
router.bfcacheId satisfies string;
useSearchParams().get("query") satisfies string | null;
getConfig().publicRuntimeConfig satisfies Record<string, unknown>;
font.className satisfies string;
useReportWebVitals((metric) => {
  metric.rating satisfies "good" | "needs-improvement" | "poor";
});
// @ts-expect-error Metadata titles cannot be numbers.
const invalidMetadata: Metadata = { title: 42 };
// @ts-expect-error reactStrictMode is boolean or null.
const invalidConfig: NextConfig = { reactStrictMode: "yes" };
// @ts-expect-error next/image requires alt text.
const invalidImage: ImageProps = { src: icon };
// @ts-expect-error next/link requires an href.
const invalidLink: LinkProps = {};
void [metadata, config, image, link, font];
`,
  );
  if (!withNext) {
    // Next.js 16.3 stable API, consumed through vinext/types without Next installed.
    // https://github.com/vercel/next.js/blob/v16.3.6/packages/next/src/client/components/catch-error.tsx
    await writeProjectFile(
      root,
      "app/error-boundary.ts",
      `
import ErrorPage, { catchError, unstable_catchError, type ErrorInfo, type ErrorProps } from "next/error";
interface Props { title: string }
const Boundary = catchError((props: Props, info: ErrorInfo) => {
  info.retry();
  info.reset();
  return props.title;
});
const LegacyBoundary = unstable_catchError((props: Props, info) => {
  info.unstable_retry();
  return props.title;
});
const InferredBoundary = catchError((props: Props, info) => {
  info.retry();
  // @ts-expect-error retry does not accept arguments.
  info.retry("unexpected");
  return props.title;
});
// Next.js ErrorInfo can be constructed without the former unstable field.
const info: ErrorInfo = { error: null, reset() {}, retry() {} };
// The stable public shape must have exactly the upstream keys.
type Assert<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
type UpstreamErrorInfo = { error: unknown; reset: () => void; retry: () => void };
type UpstreamCatchError = <P extends Record<string, any>>(
  fallback: (props: P, errorInfo: UpstreamErrorInfo) => import("react").ReactNode,
) => import("react").ComponentType<P & { children?: import("react").ReactNode }>;
type ErrorInfoContract = Assert<Equal<ErrorInfo, UpstreamErrorInfo>>;
type CatchErrorContract = Assert<Equal<typeof catchError, UpstreamCatchError>>;
const errorProps: ErrorProps = { statusCode: 500 };
void [Boundary, LegacyBoundary, InferredBoundary, ErrorPage, errorProps, info];
`,
    );
  }
  await writeProjectFile(root, "app/icon.png", "not-an-image");
  await generateRouteTypes({ root });

  const tscPath = fileURLToPath(new URL("bin/tsc", import.meta.resolve("typescript/package.json")));
  const result = spawnSync(
    process.execPath,
    [
      tscPath,
      "--ignoreConfig",
      "--strict",
      "--noEmit",
      "--skipLibCheck",
      "true",
      "--module",
      "esnext",
      "--moduleResolution",
      "bundler",
      "--target",
      "es2022",
      path.join(root, "next-env.d.ts"),
      path.join(root, "app/page.ts"),
      ...(!withNext ? [path.join(root, "app/error-boundary.ts")] : []),
    ],
    { cwd: root, encoding: "utf-8" },
  );
  if (result.error) {
    throw result.error;
  }
  return result.status === 0 ? "" : `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

const TYPED_ROUTES_INLINE_CONFIG_FIXTURE = fileURLToPath(
  new URL("./fixtures/app-typed-routes-inline-config", import.meta.url),
);
const VITE_CONFIG_THROWS_FIXTURE = fileURLToPath(
  new URL("./fixtures/vite-config-throws", import.meta.url),
);

const TYPED_ROUTES_FIXTURE = fileURLToPath(new URL("./fixtures/app-typed-routes", import.meta.url));

async function withTypedRoutesProject<T>(run: (root: string) => Promise<T>): Promise<T> {
  return withTempProject(async (root) => {
    await cp(TYPED_ROUTES_FIXTURE, root, { recursive: true });
    return run(root);
  });
}

/** Generate route types the way `vinext typegen` does, from the project's next.config. */
async function generateTypesFromNextConfig(root: string) {
  const config = await resolveNextConfig(await loadNextConfig(root, PHASE_PRODUCTION_BUILD), root);
  return generateRouteTypes({
    root,
    pageExtensions: config.pageExtensions,
    typedRoutes: config.typedRoutes,
    redirects: config.unprocessedCustomRoutes.redirects,
    rewrites: config.unprocessedCustomRoutes.rewrites,
  });
}

async function typecheckTypedRoutesFile(root: string, withNext: boolean, file: string) {
  await writeProjectFile(
    root,
    "package.json",
    JSON.stringify({
      private: true,
      dependencies: withNext ? { vinext: "*", next: "*" } : { vinext: "*" },
    }),
  );
  for (const packageName of ["vinext", "@vinext/types", "react", "@types/node", "@types/react"]) {
    await linkPackage(root, packageName);
  }
  if (withNext) await linkPackage(root, "next");
  await generateTypesFromNextConfig(root);

  // skipLibCheck as in Next.js's default tsconfig: Next.js's link.d.ts
  // template itself uses the global JSX namespace React 19's types dropped.
  const tscPath = fileURLToPath(new URL("bin/tsc", import.meta.resolve("typescript/package.json")));
  const result = spawnSync(
    process.execPath,
    [
      tscPath,
      "--ignoreConfig",
      "--strict",
      "--noEmit",
      "--skipLibCheck",
      "true",
      "--module",
      "esnext",
      "--moduleResolution",
      "bundler",
      "--target",
      "es2022",
      "--jsx",
      "react-jsx",
      path.join(root, "next-env.d.ts"),
      path.join(root, file),
    ],
    { cwd: root, encoding: "utf-8" },
  );
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

async function eventually(run: () => Promise<void>, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      await run();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw lastError;
}

describe("generateRouteTypes", () => {
  it("generates Next-compatible global route helper types from the App Router tree", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/blog/[slug]/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/docs/[...slug]/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/shop/[[...slug]]/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/api/items/[id]/route.ts", EMPTY_ROUTE);
      await writeProjectFile(root, "app/dashboard/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/dashboard/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/dashboard/@analytics/default.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/%5Fsites/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/%5Fsites/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/%5Bslug%5D/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/%5Bslug%5D/page.tsx", EMPTY_PAGE);

      const result = await generateRouteTypes({ root });
      const generated = await readFile(result.routeTypesPath, "utf-8");

      expect(result.routeTypesPath).toBe(toSlash(path.join(root, ".next/types/routes.d.ts")));
      expect(result.nextEnvPath).toBe(toSlash(path.join(root, "next-env.d.ts")));
      expect(result.nextEnvStatus).toBe("created");
      expect(generated).toContain("declare namespace VinextRouteTypes");
      expect(generated).toContain(
        'type PageRoute = "/" | "/[slug]" | "/_sites" | "/blog/[slug]" | "/dashboard" | "/docs/[...slug]" | "/shop/[[...slug]]";',
      );
      expect(generated).toContain('type LayoutRoute = "/" | "/[slug]" | "/_sites" | "/dashboard";');
      expect(generated).toContain('type RouteHandlerRoute = "/api/items/[id]";');
      expect(generated).toContain('"/[slug]": {};');
      expect(generated).toContain('"/blog/[slug]": { slug: string; };');
      expect(generated).toContain('"/docs/[...slug]": { slug: string[]; };');
      expect(generated).toContain('"/shop/[[...slug]]": { slug?: string[]; };');
      expect(generated).toContain('"/dashboard": "analytics";');
      expect(generated).toContain(
        "type PageProps<Route extends VinextRouteTypes.PageRoute = VinextRouteTypes.PageRoute>",
      );
      expect(generated).toContain("type LayoutProps<Route extends VinextRouteTypes.LayoutRoute>");
      expect(generated).toContain(
        "type RouteContext<Route extends VinextRouteTypes.RouteHandlerRoute = VinextRouteTypes.RouteHandlerRoute>",
      );
    });
  });

  it("keeps layout slots scoped to their root route group", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/(marketing)/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/(marketing)/marketing/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/(marketing)/@modal/default.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/(shop)/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/(shop)/shop/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/(shop)/@cart/default.tsx", EMPTY_PAGE);

      const { routeTypesPath } = await generateRouteTypes({ root });
      const generated = await readFile(routeTypesPath, "utf-8");

      expect(generated).toContain('type LayoutRoute = "/(marketing)" | "/(shop)";');
      expect(generated).toContain('"/(marketing)": "modal";');
      expect(generated).toContain('"/(shop)": "cart";');
      expect(generated).not.toContain('"/": "cart" | "modal";');
    });
  });

  it("maps slots to the owning layout when the slot directory has no layout", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/dashboard/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/dashboard/@analytics/default.tsx", EMPTY_PAGE);

      const { routeTypesPath } = await generateRouteTypes({ root });
      const generated = await readFile(routeTypesPath, "utf-8");

      expect(generated).toContain('type LayoutRoute = "/";');
      expect(generated).toContain('"/": "analytics";');
      expect(generated).not.toContain('"/dashboard": "analytics";');
    });
  });

  it("keeps slot-local layouts separate from their owning layout", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "app/@modal/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/@modal/page.tsx", EMPTY_PAGE);

      const { routeTypesPath } = await generateRouteTypes({ root });
      const generated = await readFile(routeTypesPath, "utf-8");

      expect(generated).toContain('type LayoutRoute = "/" | "/@modal";');
      expect(generated).toContain('"/": "modal";');
      expect(generated).toContain('"/@modal": never;');
    });
  });

  it("loads vinext's fallback types when Next.js is not installed", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);

      await generateRouteTypes({ root });
      const generated = await readFile(path.join(root, "next-env.d.ts"), "utf-8");

      expect(generated).toContain('import "vinext/types";');
      expect(generated).not.toContain('/// <reference types="next" />');
      expect(generated).toContain('import "./.next/types/routes.d.ts";');
      expect(generated).not.toContain('/// <reference path="./.next/types/routes.d.ts" />');
    });
  });

  it("reports whether next-env.d.ts was created, updated, or unchanged", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);

      expect((await generateRouteTypes({ root })).nextEnvStatus).toBe("created");
      expect((await generateRouteTypes({ root })).nextEnvStatus).toBe("unchanged");

      await writeProjectFile(root, "next-env.d.ts", "outdated\n");
      expect((await generateRouteTypes({ root })).nextEnvStatus).toBe("updated");
    });
  });

  it("generates Next-compatible nullable navigation hooks for hybrid apps", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "pages/index.tsx", EMPTY_PAGE);

      const { routeTypesPath } = await generateRouteTypes({ root });
      const generated = await readFile(routeTypesPath, "utf-8");

      expect(generated).toContain('declare module "next/navigation"');
      expect(generated).toContain("function useParams<");
      expect(generated).toContain(">(): T | null;");
      expect(generated).toContain("function usePathname(): string | null;");
    });
  });

  it("uses Next.js types when Next.js is installed", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "node_modules/next/package.json", '{"name":"next"}\n');
      await writeProjectFile(
        root,
        "package.json",
        '{"private":true,"dependencies":{"vinext":"*","next":"*"}}\n',
      );

      await generateRouteTypes({ root });
      const generated = await readFile(path.join(root, "next-env.d.ts"), "utf-8");

      expect(generated).toContain('/// <reference types="next" />');
      expect(generated).toContain('/// <reference types="next/image-types/global" />');
      expect(generated).toContain('import "vinext/types/augmentations";');
      expect(generated).not.toContain('import "vinext/types";');
    });
  });

  it("ignores a resolvable Next.js package that the project does not declare", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "node_modules/next/package.json", '{"name":"next"}\n');
      await writeProjectFile(
        root,
        "package.json",
        '{"private":true,"dependencies":{"vinext":"*"}}\n',
      );

      await generateRouteTypes({ root });
      const generated = await readFile(path.join(root, "next-env.d.ts"), "utf-8");

      expect(generated).toContain('import "vinext/types";');
      expect(generated).not.toContain('/// <reference types="next" />');
    });
  });

  it("type-checks next imports from the workspace fallback without Next.js", async () => {
    await withTempProject(async (root) => {
      expect(await typecheckConsumer(root, false)).toBe("");
      expect(await readFile(path.join(root, "next-env.d.ts"), "utf-8")).toContain(
        'import "vinext/types";',
      );
    });
  });

  it("installs @vinext/types transitively from packed vinext without Next.js", async () => {
    await withTempProject(async (root) => {
      const packDir = path.join(root, "packs");
      const consumer = path.join(root, "consumer");
      await mkdir(packDir, { recursive: true });
      await mkdir(consumer, { recursive: true });

      const pnpm = "pnpm";
      runCommand(pnpm, ["pack", "--pack-destination", packDir], path.resolve("packages/types"));
      // Skip prepack: it rebuilds vinext with `clean: true`, wiping
      // packages/vinext/dist while unit files running in parallel resolve
      // vinext's package exports from it. Pack the dist the install built.
      runCommand(
        pnpm,
        ["pack", "--config.ignore-scripts=true", "--pack-destination", packDir],
        path.resolve("packages/vinext"),
      );

      const tarballs = await readdir(packDir);
      const typesTarball = tarballs.find((name) => name.startsWith("vinext-types-"));
      const vinextTarball = tarballs.find(
        (name) => name.startsWith("vinext-") && !name.startsWith("vinext-types-"),
      );
      expect(typesTarball).toBeDefined();
      expect(vinextTarball).toBeDefined();

      const typesVersion = await readPackageVersion(path.resolve("packages/types/package.json"));

      await writeProjectFile(
        consumer,
        "package.json",
        JSON.stringify({
          private: true,
          dependencies: { vinext: `file:${path.join(packDir, vinextTarball!)}` },
        }),
      );
      await writeProjectFile(
        consumer,
        ".pnpmfile.cjs",
        `module.exports = { hooks: { readPackage(pkg) {\n` +
          `  if (pkg.name === "vinext") {\n` +
          `    const declared = pkg.dependencies?.["@vinext/types"];\n` +
          `    if (declared !== ${JSON.stringify(`^${typesVersion}`)}) throw new Error("packed vinext does not declare the matching @vinext/types version");\n` +
          `    pkg.dependencies = { "@vinext/types": ${JSON.stringify(`file:${path.join(packDir, typesTarball!)}`)} };\n` +
          `    pkg.peerDependencies = {};\n` +
          `  }\n` +
          `  return pkg;\n` +
          `} } };\n`,
      );
      runCommand(pnpm, ["install", "--offline", "--ignore-scripts"], consumer);
      for (const packageName of ["@types/node", "@types/react", "@types/react-dom"]) {
        await linkPackage(consumer, packageName);
      }

      const virtualStore = path.join(consumer, "node_modules/.pnpm");
      const typesStoreEntry = (await readdir(virtualStore)).find((entry) =>
        entry.startsWith("@vinext+types@"),
      );
      expect(typesStoreEntry).toBeDefined();
      const installedTypesManifest = path.join(
        virtualStore,
        typesStoreEntry!,
        "node_modules/@vinext/types/package.json",
      );
      expect(JSON.parse(await readFile(installedTypesManifest, "utf-8"))).toMatchObject({
        name: "@vinext/types",
      });

      await writeProjectFile(
        consumer,
        "app/page.ts",
        'import type { NextConfig } from "next";\nconst config: NextConfig = {};\nvoid config;\n',
      );
      await generateRouteTypes({ root: consumer });
      expect(await readFile(path.join(consumer, "next-env.d.ts"), "utf-8")).toContain(
        'import "vinext/types";',
      );
      runCommand(
        process.execPath,
        [
          path.resolve("node_modules/typescript/bin/tsc"),
          "--ignoreConfig",
          "--strict",
          "--noEmit",
          "--module",
          "esnext",
          "--moduleResolution",
          "bundler",
          "--target",
          "esnext",
          path.join(consumer, "next-env.d.ts"),
          path.join(consumer, "app/page.ts"),
        ],
        consumer,
      );
    });
  }, 30_000);

  it("continues using Next.js's own types when both packages are installed", async () => {
    await withTempProject(async (root) => {
      expect(await typecheckConsumer(root, true)).toBe("");
      const generated = await readFile(path.join(root, "next-env.d.ts"), "utf-8");
      expect(generated).toContain('/// <reference types="next" />');
      expect(generated).not.toContain('import "vinext/types";');
    });
  });

  it("switches generated next-env.d.ts between vinext and Next.js types", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);
      await writeProjectFile(
        root,
        "package.json",
        '{"private":true,"dependencies":{"vinext":"*"}}\n',
      );

      await generateRouteTypes({ root });
      expect(await readFile(path.join(root, "next-env.d.ts"), "utf-8")).toContain(
        'import "vinext/types";',
      );

      await writeProjectFile(root, "node_modules/next/package.json", '{"name":"next"}\n');
      await writeProjectFile(
        root,
        "package.json",
        '{"private":true,"dependencies":{"vinext":"*","next":"*"}}\n',
      );
      await generateRouteTypes({ root });
      expect(await readFile(path.join(root, "next-env.d.ts"), "utf-8")).toContain(
        '/// <reference types="next" />',
      );

      await rm(path.join(root, "node_modules/next"), { recursive: true, force: true });
      await writeProjectFile(
        root,
        "package.json",
        '{"private":true,"dependencies":{"vinext":"*"}}\n',
      );
      await generateRouteTypes({ root });
      expect(await readFile(path.join(root, "next-env.d.ts"), "utf-8")).toContain(
        'import "vinext/types";',
      );
    });
  });

  it("migrates a generated Pages Router next-env.d.ts to the vinext fallback", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "pages/index.tsx", EMPTY_PAGE);
      await writeProjectFile(
        root,
        "next-env.d.ts",
        `/// <reference types="next" />

// NOTE: This file should not be edited
// see https://nextjs.org/docs/pages/api-reference/config/typescript for more information.
`,
      );

      await generateRouteTypes({ root });
      const generated = await readFile(path.join(root, "next-env.d.ts"), "utf-8");

      expect(generated).toContain('import "vinext/types";');
      expect(generated).toContain("https://nextjs.org/docs/pages/api-reference/config/typescript");
    });
  });

  // Ported from Next.js: test/development/typescript-app-type-declarations/
  // typescript-app-type-declarations.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/development/typescript-app-type-declarations/typescript-app-type-declarations.test.ts
  it("overwrites an incorrect next-env.d.ts", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);
      const customContent = '/// <reference types="custom" />\n';
      await writeProjectFile(root, "next-env.d.ts", customContent);

      await generateRouteTypes({ root });
      const generated = await readFile(path.join(root, "next-env.d.ts"), "utf-8");

      expect(generated).not.toBe(customContent);
      expect(generated).toContain('import "vinext/types";');
      expect(generated).toContain('import "./.next/types/routes.d.ts";');
    });
  });

  it("preserves the existing next-env.d.ts line endings", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, "next-env.d.ts", "incorrect\r\ncontent\r\n");

      await generateRouteTypes({ root });
      const generated = await readFile(path.join(root, "next-env.d.ts"), "utf-8");

      expect(generated).toContain("\r\n");
      expect(generated.replaceAll("\r\n", "")).not.toContain("\n");
    });
  });

  it("updates generated route helper types when App Router files are added in dev", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);

      let server: ViteDevServer | null = null;
      try {
        // `appDir` in the vinext plugin options names the project root, not
        // the App Router directory; the plugin auto-detects `app/` (or
        // `src/app/`) under it. Pass the project root explicitly here so
        // the dev server uses the same root path for both Vite and vinext.
        server = await createServer({
          root,
          logLevel: "silent",
          plugins: [vinext({ appDir: root })],
        });

        const generatedPath = path.join(root, ".next", "types", "routes.d.ts");
        await eventually(async () => {
          expect(await readFile(generatedPath, "utf-8")).toContain('type PageRoute = "/";');
        });

        const aboutPage = path.join(root, "app/about/page.tsx");
        await writeProjectFile(root, "app/about/page.tsx", EMPTY_PAGE);
        server.watcher.emit("add", aboutPage);

        await eventually(async () => {
          expect(await readFile(generatedPath, "utf-8")).toContain(
            'type PageRoute = "/" | "/about";',
          );
        });

        const blogPage = path.join(root, "app/blog/page.tsx");
        const docsPage = path.join(root, "app/docs/page.tsx");
        await writeProjectFile(root, "app/blog/page.tsx", EMPTY_PAGE);
        await writeProjectFile(root, "app/docs/page.tsx", EMPTY_PAGE);
        server.watcher.emit("add", blogPage);
        server.watcher.emit("add", docsPage);

        await eventually(async () => {
          expect(await readFile(generatedPath, "utf-8")).toContain(
            'type PageRoute = "/" | "/about" | "/blog" | "/docs";',
          );
        });
      } finally {
        await server?.close();
      }
    });
  });

  it("does not block dev server startup when initial route type generation fails", async () => {
    await withTempProject(async (root) => {
      await writeProjectFile(root, "app/layout.tsx", EMPTY_LAYOUT);
      await writeProjectFile(root, "app/page.tsx", EMPTY_PAGE);
      await writeProjectFile(root, ".next", "not a directory\n");
      const warnings: string[] = [];
      const logger = createLogger("silent");
      logger.warn = (message) => {
        warnings.push(message);
      };

      let server: ViteDevServer | null = null;
      try {
        server = await createServer({
          root,
          customLogger: logger,
          plugins: [vinext({ appDir: root })],
        });

        expect(server).toBeTruthy();
        await eventually(async () => {
          expect(
            warnings.some((warning) => warning.includes("Failed to regenerate route types")),
          ).toBe(true);
        });
      } finally {
        await server?.close();
      }
    });
  });
});

// Ported from Next.js: test/e2e/app-dir/typed-routes/typed-links.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/typed-routes/typed-links.test.ts
describe("generateRouteTypes with typedRoutes", () => {
  it("generates types for next/link from every route Next.js accepts as an href", async () => {
    await withTypedRoutesProject(async (root) => {
      const result = await generateTypesFromNextConfig(root);
      const linkTypesPath = path.join(root, ".next", "types", "link.d.ts");
      expect(result.linkTypesPath).toBe(linkTypesPath);

      const dts = await readFile(linkTypesPath, "utf-8");
      expect(dts).toContain(`declare module 'next/link'`);
      expect(dts).toContain(`declare module 'next/navigation'`);
      expect(dts).toContain(`declare module 'next/form'`);
      expect(dts).toContain(`declare module 'next' {`);
      // The handler route from app/api-test/route.ts.
      expect(dts).toContain("`/api-test`");

      const staticRoutes = dts.slice(
        dts.indexOf("type StaticRoutes ="),
        dts.indexOf("type DynamicRoutes"),
      );
      const dynamicRoutes = dts.slice(
        dts.indexOf("type DynamicRoutes"),
        dts.indexOf("type RouteImpl"),
      );
      // Static routes: App Router pages (route groups and slots dropped, only
      // %5F decoded, so app/x/%5Bslug%5D stays a literal static route),
      // Pages Router pages, App route handlers and, as in Next.js, Pages
      // Router API routes by file path. Like Next.js, app/legacy/page.jsx
      // (not a page.ts(x) or .md(x) file) and pages/api/index.ts (the
      // reserved /api page) are left out. As in Next.js, the (..) marker
      // below the @modal slot climbs from feed/foo, so it intercepts /feed/bar.
      // Route handlers below a slot or an interception marker count too, as
      // in Next.js: app/dashboard/@team/members and app/feed/(.)hooks, and so
      // do slot pages with no page of their own: app/feed/@modal/profile.
      // Like Next.js, which reads app files in sorted path order, the first
      // file of a route names it: app/dashboard/@analytics/page.tsx sorts
      // before app/dashboard/page.tsx.
      expect(staticRoutes).toBe(`type StaticRoutes = 
    | \`/\` // app/page.tsx
    | \`/about\` // pages/about.tsx
    | \`/api-test\` // app/api-test/route.ts
    | \`/dashboard\` // app/dashboard/@analytics/page.tsx
    | \`/dashboard/members\` // app/dashboard/@team/members/route.ts
    | \`/dashboard/settings\` // app/dashboard/@analytics/settings/page.tsx
    | \`/feed\` // app/feed/page.tsx
    | \`/feed/%5Bslug%5D\` // app/feed/(.)%5Bslug%5D/page.tsx
    | \`/feed/bar\` // app/feed/@modal/foo/(..)bar/page.tsx
    | \`/feed/hooks\` // app/feed/(.)hooks/route.ts
    | \`/feed/profile\` // app/feed/@modal/profile/page.tsx
    | \`/x/%5Bslug%5D\` // app/x/%5Bslug%5D/page.tsx
    | \`pages/api/hello.ts\` // pages/api/hello.ts
  `);
      // Dynamic routes, including redirect and rewrite sources converted from
      // path-to-regexp syntax, and the route app/feed/(.)item/[id] intercepts,
      // which has no page of its own. Like Next.js, the route
      // app/feed/(.)%5Bslug%5D intercepts stays a literal static route above.
      expect(dynamicRoutes).toBe(`type DynamicRoutes<T extends string = string> = 
    | \`/_shop/\${OptionalCatchAllSlug<T>}\` // app/%5Fshop/[[...category]]/page.tsx
    | \`/api-legacy/\${SafeSlug<T>}/\${OptionalCatchAllSlug<T>}\` // /api-legacy/[version]/[[...endpoint]]
    | \`/api/docs/\${CatchAllSlug<T>}\` // app/api/docs/[...slug]/route.ts
    | \`/api/shop/\${OptionalCatchAllSlug<T>}\` // app/api/shop/[[...category]]/route.ts
    | \`/api/users/\${SafeSlug<T>}\` // app/api/users/[id]/route.ts
    | \`/blog/\${SafeSlug<T>}/\${OptionalCatchAllSlug<T>}\` // /blog/[category]/[[...slug]]
    | \`/docs-old/\${CatchAllSlug<T>}\` // /docs-old/[...path]
    | \`/docs/\${CatchAllSlug<T>}\` // app/docs/[...slug]/page.tsx
    | \`/feed/item/\${SafeSlug<T>}\` // app/feed/(.)item/[id]/page.tsx
    | \`/gallery/photo/\${SafeSlug<T>}\` // app/gallery/photo/[id]/page.tsx
    | \`/project/\${SafeSlug<T>}\` // app/(logged-in)/project/[slug]/page.tsx
    | \`/users/\${SafeSlug<T>}\` // pages/users/[id].tsx

  `);

      const nextEnv = await readFile(path.join(root, "next-env.d.ts"), "utf-8");
      expect(nextEnv).toContain(
        'import "./.next/types/routes.d.ts";\nimport "./.next/types/link.d.ts";\n',
      );
    });
  });

  it("falls back to string routes when the project has none", async () => {
    await withTempProject(async (root) => {
      await generateRouteTypes({ root, typedRoutes: true });
      const dts = await readFile(path.join(root, ".next", "types", "link.d.ts"), "utf-8");
      expect(dts).toContain("type StaticRoutes = never");
      expect(dts).toContain("type RouteImpl<T> = string & {}");
    });
  });

  // Ported from Next.js: convertCustomRouteSource cases in
  // test/e2e/app-dir/typed-routes/typed-routes.test.ts, plus the sources it
  // skips or forks.
  it("converts redirect and rewrite sources like Next.js", async () => {
    await withTempProject(async (root) => {
      await generateRouteTypes({
        root,
        typedRoutes: true,
        redirects: [
          { source: "/old/:id" },
          { source: "/numbers/:id(\\d+)" },
          { source: "/everything/(.*)" },
          { source: "/some/(.+)" },
          { source: "/lang/:locale(en|fr)?" },
          { source: "/opt/:mode(edit)?" },
        ],
        rewrites: {
          beforeFiles: [{ source: "/before/:slug+" }],
          afterFiles: [],
          fallback: [{ source: "/fallback/:path*" }],
        },
      });
      const dts = await readFile(path.join(root, ".next", "types", "link.d.ts"), "utf-8");
      expect(dts).toContain("| `/old/${SafeSlug<T>}` // /old/[id]");
      expect(dts).toContain(
        "| `/everything/${OptionalCatchAllSlug<T>}` // /everything/[[...slug]]",
      );
      expect(dts).toContain("| `/some/${CatchAllSlug<T>}` // /some/[...slug]");
      expect(dts).toContain("| `/before/${CatchAllSlug<T>}` // /before/[...slug]");
      expect(dts).toContain("| `/fallback/${OptionalCatchAllSlug<T>}` // /fallback/[[...path]]");
      // An optional plain-text param forks the route, keeping its prefix.
      expect(dts).toContain("| `/opt/` // /opt/");
      expect(dts).toContain("| `/opt/edit` // /opt/edit");
      // Custom regex params can't be typed, so Next.js skips the source.
      expect(dts).not.toContain("/numbers");
      expect(dts).not.toContain("/lang");
    });
  });

  // Next.js's typegen calls the redirects() and rewrites() callbacks itself
  // (createRouteTypesManifest), so it never sees the locale-prefixed copies
  // its router adds for i18n.
  it("types redirect and rewrite sources as written, without i18n locale prefixes", async () => {
    await withTempProject(async (root) => {
      const config = await resolveNextConfig(
        {
          typedRoutes: true,
          i18n: { locales: ["en", "fr"], defaultLocale: "en" },
          redirects: async () => [
            { source: "/old/:slug", destination: "/new/:slug", permanent: false },
          ],
          rewrites: async () => [{ source: "/legacy/:path+", destination: "/docs/:path+" }],
        },
        root,
      );
      // The runtime redirects carry the locale-prefixed copies.
      expect(config.redirects.map((redirect) => redirect.source)).toContain("/en/old/:slug");

      await generateRouteTypes({
        root,
        typedRoutes: config.typedRoutes,
        redirects: config.unprocessedCustomRoutes.redirects,
        rewrites: config.unprocessedCustomRoutes.rewrites,
      });
      const dts = await readFile(path.join(root, ".next", "types", "link.d.ts"), "utf-8");
      expect(dts).toContain("| `/old/${SafeSlug<T>}` // /old/[slug]");
      expect(dts).toContain("| `/legacy/${CatchAllSlug<T>}` // /legacy/[...path]");
      expect(dts).not.toContain("/en/");
      expect(dts).not.toContain("/fr/");
    });
  });

  it("takes Pages Router routes only from the given pagesDir", async () => {
    await withTypedRoutesProject(async (root) => {
      await generateRouteTypes({ root, pagesDir: null, typedRoutes: true });
      const dts = await readFile(path.join(root, ".next", "types", "link.d.ts"), "utf-8");
      expect(dts).toContain("| `/dashboard` // app/dashboard/@analytics/page.tsx");
      expect(dts).not.toContain("pages/");
    });
  });

  // What `vinext typegen` does: read the plugin's inline nextConfig and its
  // appDir from the Vite config, as the plugin itself would.
  it("reads the project root, typedRoutes and the route directories from the Vite config like the plugin", async () => {
    await withTempProject(async (root) => {
      await cp(TYPED_ROUTES_INLINE_CONFIG_FIXTURE, root, { recursive: true });
      await linkPackage(root, "vinext");

      // The fixture's Vite config sets root: "site" and appDir: "frontend",
      // and its inline nextConfig turns typedRoutes on only when it sees
      // site/.env.staging, which the plugin loads from that root in the
      // config's mode: "staging", and the NODE_ENV from before the Vite
      // config changed it.
      expect(process.env.VINEXT_TEST_TYPED_ROUTES).toBeUndefined();
      const nodeEnv = process.env.NODE_ENV;
      let projectConfig: Awaited<ReturnType<typeof loadProjectConfig>>;
      try {
        projectConfig = await loadProjectConfig(root, PHASE_PRODUCTION_BUILD, "production");
        expect(process.env.NODE_ENV).toBe(nodeEnv);
      } finally {
        unloadDotenv();
        Reflect.set(process.env, "NODE_ENV", nodeEnv);
      }
      const projectRoot = path.join(root, "site");
      expect(projectConfig.root).toBe(projectRoot);
      const config = await resolveNextConfig(projectConfig.nextConfig, projectConfig.root);
      expect(config.typedRoutes).toBe(true);
      expect(projectConfig.routeRoot?.appDir).toBe("frontend");

      const routeDirs = resolveProjectRouteDirs(projectConfig.root, projectConfig.routeRoot ?? {});
      expect(routeDirs).toEqual({
        appDir: path.join(projectRoot, "frontend", "app"),
        pagesDir: path.join(projectRoot, "frontend", "pages"),
      });
      const result = await generateRouteTypes({
        root: projectConfig.root,
        ...routeDirs,
        typedRoutes: config.typedRoutes,
      });
      expect(result.linkTypesPath).toBe(path.join(projectRoot, ".next", "types", "link.d.ts"));
      const dts = await readFile(result.linkTypesPath!, "utf-8");
      expect(dts).toContain("| `/` // frontend/app/page.tsx");
      expect(dts).toContain("| `/about` // frontend/pages/about.tsx");
    });
  }, 30_000);

  // `vinext typegen <dir>`, like `vite build <dir>`, keeps the given root.
  it("keeps an explicitly given root over the Vite config's root", async () => {
    await withTempProject(async (root) => {
      await cp(TYPED_ROUTES_INLINE_CONFIG_FIXTURE, root, { recursive: true });
      await linkPackage(root, "vinext");
      const nodeEnv = process.env.NODE_ENV;
      try {
        const projectConfig = await loadProjectConfig(
          root,
          PHASE_PRODUCTION_BUILD,
          "production",
          true,
        );
        expect(projectConfig.root).toBe(root);
        expect(projectConfig.routeRoot?.appDir).toBe("frontend");
      } finally {
        unloadDotenv();
        Reflect.set(process.env, "NODE_ENV", nodeEnv);
      }
    });
  }, 30_000);

  it("fails on a Vite config that fails to load, as dev and build do", async () => {
    await expect(
      loadProjectConfig(VITE_CONFIG_THROWS_FIXTURE, PHASE_PRODUCTION_BUILD, "production"),
    ).rejects.toThrow("broken vite config");
  });

  it("leaves the App Router out under disableAppRouter, like the plugin", async () => {
    await withTypedRoutesProject(async (root) => {
      expect(resolveProjectRouteDirs(root, {})).toEqual({
        appDir: path.join(root, "app"),
        pagesDir: path.join(root, "pages"),
      });
      expect(resolveProjectRouteDirs(root, { disableAppRouter: true })).toEqual({
        appDir: null,
        pagesDir: path.join(root, "pages"),
      });
    });
  });

  it("does not write link.d.ts when typedRoutes is off, and removes a stale one", async () => {
    await withTypedRoutesProject(async (root) => {
      await generateTypesFromNextConfig(root);
      const linkTypesPath = path.join(root, ".next", "types", "link.d.ts");
      expect(await readFile(linkTypesPath, "utf-8")).toContain(`declare module 'next/link'`);

      const result = await generateRouteTypes({ root });
      expect(result.linkTypesPath).toBeNull();
      await expect(readFile(linkTypesPath, "utf-8")).rejects.toMatchObject({ code: "ENOENT" });
      const nextEnv = await readFile(path.join(root, "next-env.d.ts"), "utf-8");
      expect(nextEnv).toContain('import "./.next/types/routes.d.ts";');
      expect(nextEnv).not.toContain("link.d.ts");
    });
  });

  for (const withNext of [true, false]) {
    const types = withNext ? "Next.js's own types" : "the vinext fallback types";

    it(`passes type checking with valid routes against ${types}`, async () => {
      await withTypedRoutesProject(async (root) => {
        const { status, output } = await typecheckTypedRoutesFile(
          root,
          withNext,
          "typecheck/valid-links.tsx",
        );
        expect(output).toBe("");
        expect(status).toBe(0);
      });
    }, 30_000);

    it(`fails type checking with invalid routes against ${types}`, async () => {
      await withTypedRoutesProject(async (root) => {
        const { status, output } = await typecheckTypedRoutesFile(
          root,
          withNext,
          "typecheck/invalid-links.tsx",
        );
        expect(status).not.toBe(0);
        expect(output).toContain(`Type '"/invalid-route"' is not assignable to type`);
        expect(output).toContain(
          `Argument of type '"/invalid-route"' is not assignable to parameter of type 'RouteImpl<"/invalid-route">'.`,
        );
        expect(output).toContain(
          `Argument of type '"/another-invalid-route"' is not assignable to parameter of type 'RouteImpl<"/another-invalid-route">'.`,
        );
        expect(output).toContain(
          `Argument of type '"/invalid-push"' is not assignable to parameter of type 'RouteImpl<"/invalid-push">'.`,
        );
        expect(output).toContain(`Type '"/invalid-form"' is not assignable to type`);
      });
    }, 30_000);
  }

  it("types the Pages Router routes of the directory the plugin resolved in dev", async () => {
    await withTempProject(async (root) => {
      // vinext({ appDir }) names the directory holding app/ and pages/.
      const baseDir = path.join(root, "frontend");
      await cp(TYPED_ROUTES_FIXTURE, baseDir, { recursive: true });

      let server: ViteDevServer | null = null;
      try {
        server = await createServer({
          root,
          logLevel: "silent",
          plugins: [vinext({ appDir: baseDir, nextConfig: { typedRoutes: true } })],
        });

        await eventually(async () => {
          const dts = await readFile(path.join(root, ".next", "types", "link.d.ts"), "utf-8");
          expect(dts).toContain("| `/about` // frontend/pages/about.tsx");
          expect(dts).toContain("| `/dashboard` // frontend/app/dashboard/@analytics/page.tsx");
        });
      } finally {
        await server?.close();
      }
    });
  }, 30_000);

  // A hybrid production build runs a second, Pages-only vinext instance for
  // the Pages Router server. It must not rewrite the types without the App
  // Router routes.
  it("keeps both routers' routes after a hybrid production build", async () => {
    const root = await createIsolatedFixture(TYPED_ROUTES_FIXTURE, "vinext-typed-routes-hybrid-");
    try {
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir: root })],
        logLevel: "silent",
        // Run vinext's build lifecycle, as `vinext build` does.
        [VINEXT_BUILD_LIFECYCLE_CONFIG]: {},
      } as Parameters<typeof createBuilder>[0]);
      await builder.buildApp();
      // The hybrid Pages Router server bundle was built.
      expect(existsSync(path.join(root, "dist", "server", "entry.js"))).toBe(true);

      const linkTypes = await readFile(path.join(root, ".next", "types", "link.d.ts"), "utf-8");
      expect(linkTypes).toContain("| `/about` // pages/about.tsx");
      expect(linkTypes).toContain("| `/dashboard` // app/dashboard/@analytics/page.tsx");
      const routeTypes = await readFile(path.join(root, ".next", "types", "routes.d.ts"), "utf-8");
      expect(routeTypes).toContain('"/dashboard"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("updates typed links when Pages Router files are added in dev", async () => {
    await withTypedRoutesProject(async (root) => {
      let server: ViteDevServer | null = null;
      try {
        server = await createServer({
          root,
          logLevel: "silent",
          plugins: [vinext({ appDir: root })],
        });

        const linkTypesPath = path.join(root, ".next", "types", "link.d.ts");
        await eventually(async () => {
          expect(await readFile(linkTypesPath, "utf-8")).toContain("| `/about` // pages/about.tsx");
        });

        const contactPage = path.join(root, "pages/contact.tsx");
        await writeProjectFile(root, "pages/contact.tsx", EMPTY_PAGE);
        server.watcher.emit("add", contactPage);

        await eventually(async () => {
          expect(await readFile(linkTypesPath, "utf-8")).toContain(
            "| `/contact` // pages/contact.tsx",
          );
        });
      } finally {
        await server?.close();
      }
    });
  }, 30_000);
});

describe("dev route type generation on server close", () => {
  // The dev server starts route type generation in the background. Once
  // server.close() resolves it must have finished writing into the project,
  // or removing the project right afterwards races it and fails with
  // ENOTEMPTY when `.next/types` is recreated mid-removal.
  it("waits for in-flight route type generation before server.close() resolves", async () => {
    const tmpDir = await createIsolatedFixture(PAGES_FIXTURE_DIR, "vinext-close-typegen-");
    const typesDir = toSlash(path.join(tmpDir, ".next", "types"));
    const originalMkdir = fsPromises.mkdir.bind(fsPromises);
    const originalWriteFile = fsPromises.writeFile.bind(fsPromises);
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => (markEntered = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const events: string[] = [];
    let pendingWrites = 0;

    // Hold route type generation at its `mkdir(.next/types)` until released,
    // so it is deterministically still in flight when close() starts.
    const mkdirSpy = vi.spyOn(fsPromises, "mkdir").mockImplementation((async (
      target: Parameters<typeof fsPromises.mkdir>[0],
      options?: Parameters<typeof fsPromises.mkdir>[1],
    ) => {
      if (toSlash(String(target)) !== typesDir) return originalMkdir(target, options);
      pendingWrites++;
      try {
        markEntered();
        await released;
        return await originalMkdir(target, options);
      } finally {
        pendingWrites--;
      }
    }) as typeof fsPromises.mkdir);
    const writeFileSpy = vi.spyOn(fsPromises, "writeFile").mockImplementation((async (
      ...args: Parameters<typeof fsPromises.writeFile>
    ) => {
      const target = typeof args[0] === "string" ? toSlash(args[0]) : null;
      const inProject = target?.startsWith(`${toSlash(tmpDir)}/`) ?? false;
      if (inProject) pendingWrites++;
      try {
        return await originalWriteFile(...args);
      } finally {
        if (inProject) {
          pendingWrites--;
          events.push(`write ${path.basename(target!)}`);
        }
      }
    }) as typeof fsPromises.writeFile);

    try {
      await rm(path.join(tmpDir, ".next"), { recursive: true, force: true });
      const { server } = await startFixtureServer(tmpDir, { appDir: null, listen: false });
      await entered;

      const closed = server.close().then(() => {
        events.push("closed");
        return "closed" as const;
      });
      // Without waiting for the blocked generation, close() resolves on its own.
      const outcome = await Promise.race([
        closed,
        new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 1_000)),
      ]);
      expect(outcome).toBe("pending");

      release();
      await closed;
      expect(pendingWrites).toBe(0);
      expect(events.at(-1)).toBe("closed");
      expect(events).toContain("write routes.d.ts");

      // No retries: a write still in flight makes this fail with ENOTEMPTY.
      await rm(tmpDir, { recursive: true });
      expect(existsSync(tmpDir)).toBe(false);
    } finally {
      release();
      mkdirSpy.mockRestore();
      writeFileSpy.mockRestore();
      // Only the cleanup retries: a released generation may still be writing
      // when an assertion above has failed.
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }, 30_000);
});
