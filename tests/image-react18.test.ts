/**
 * next/image React 18 compatibility tests.
 *
 * Mirrors Next.js PR #103800 ("Fix Rspack React 18 builds failing on
 * next/image's named 'use' import"):
 * https://github.com/vercel/next.js/pull/103800
 *
 * Verifies:
 * 1. `next/image` feature-detects React 19+ via `React.use` on the default
 *    export rather than a static named `{ use }` import.
 * 2. React 18 renders lowercase `fetchpriority` while React 19+ renders
 *    camelCase `fetchPriority` across all render paths (local, unoptimized,
 *    custom loader, remote fill, and remote @unpic/react).
 * 3. A Vite production build of an app using `next/image` compiles cleanly
 *    against a strict ESM React 18 module that does not export `use` (and
 *    `react-dom` without `preload`), with zero missing-export warnings.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { build, type Rollup } from "vite";
import React from "react";
import ReactDOMServer from "react-dom/server";

const IMAGE_SHIM_PATH = path.resolve(import.meta.dirname, "../packages/vinext/src/shims/image.tsx");

function extractImgTag(html: string): string {
  const match = html.match(/<img\b[^>]*>/);
  expect(match).not.toBeNull();
  return match![0];
}

describe("next/image React 18 vs React 19+ fetchPriority handling", () => {
  afterEach(() => {
    vi.doUnmock("react");
    vi.doUnmock("react-dom");
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("emits camelCase fetchPriority on React 19+ across all render branches", async () => {
    const { default: Image } = await import("../packages/vinext/src/shims/image.js");

    // Local image with priority
    const localHtml = ReactDOMServer.renderToString(
      React.createElement(Image, {
        alt: "local",
        src: "/hero.png",
        width: 800,
        height: 600,
        priority: true,
      }),
    );
    const localImg = extractImgTag(localHtml);
    expect(localImg).toContain('fetchPriority="high"');
    expect(localImg).not.toContain("fetchpriority=");

    // Local image with explicit fetchPriority overriding priority
    const overrideImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "override",
          src: "/hero.png",
          width: 800,
          height: 600,
          priority: true,
          fetchPriority: "low",
        }),
      ),
    );
    expect(overrideImg).toContain('fetchPriority="low"');
    expect(overrideImg).not.toContain("fetchpriority=");

    // Unoptimized image
    const unoptImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "unopt",
          src: "/hero.png",
          width: 200,
          height: 100,
          unoptimized: true,
          priority: true,
        }),
      ),
    );
    expect(unoptImg).toContain('fetchPriority="high"');
    expect(unoptImg).not.toContain("fetchpriority=");

    // Custom loader image
    const loaderImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "loader",
          src: "/hero.png",
          width: 200,
          height: 100,
          loader: ({ src, width }) => `https://cdn.example.com${src}?w=${width}`,
          priority: true,
        }),
      ),
    );
    expect(loaderImg).toContain('fetchPriority="high"');
    expect(loaderImg).not.toContain("fetchpriority=");

    // Remote fill image
    const remoteFillImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "remote fill",
          src: "https://images.unsplash.com/photo-fill",
          fill: true,
          priority: true,
        }),
      ),
    );
    expect(remoteFillImg).toContain('fetchPriority="high"');
    expect(remoteFillImg).not.toContain("fetchpriority=");

    // Remote constrained image (@unpic/react)
    const remoteUnpicImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "remote unpic",
          src: "https://images.unsplash.com/photo-unpic",
          width: 400,
          height: 300,
          priority: true,
        }),
      ),
    );
    expect(remoteUnpicImg).toContain('fetchPriority="high"');
    expect(remoteUnpicImg).not.toContain("fetchpriority=");

    // Without priority or fetchPriority, neither attribute is rendered
    const plainImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "plain",
          src: "/plain.png",
          width: 100,
          height: 100,
        }),
      ),
    );
    expect(plainImg).not.toMatch(/fetchpriority=/i);
  });

  it("emits lowercase fetchpriority on React 18 (when React.use is absent) across all render branches", async () => {
    // React 19's renderToString emits a dev warning when serializing lowercase
    // `fetchpriority` (which is the valid prop name on React 18).
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    vi.resetModules();
    vi.doMock("react", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("react");
      const defaultExport = (actual.default ?? actual) as Record<string, unknown>;
      const { use: _removedUse, ...react18Default } = defaultExport;
      const { use: _removedNamedUse, default: _removedDefault, ...react18Named } = actual;
      return {
        ...react18Named,
        default: react18Default,
      };
    });
    vi.doMock("react-dom", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("react-dom");
      const defaultExport = (actual.default ?? actual) as Record<string, unknown>;
      const { preload: _removedPreload, ...reactDom18Default } = defaultExport;
      const {
        preload: _removedNamedPreload,
        default: _removedDefault,
        ...reactDom18Named
      } = actual;
      return {
        ...reactDom18Named,
        default: reactDom18Default,
      };
    });

    const { default: Image } = await import("../packages/vinext/src/shims/image.js");

    // Local image with priority
    const localImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "local",
          src: "/hero.png",
          width: 800,
          height: 600,
          priority: true,
        }),
      ),
    );
    expect(localImg).toContain('fetchpriority="high"');
    expect(localImg).not.toContain("fetchPriority=");

    // Local image with explicit fetchPriority prop
    const explicitImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "explicit",
          src: "/hero.png",
          width: 800,
          height: 600,
          fetchPriority: "low",
        }),
      ),
    );
    expect(explicitImg).toContain('fetchpriority="low"');
    expect(explicitImg).not.toContain("fetchPriority=");

    // Unoptimized image
    const unoptImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "unopt",
          src: "/hero.png",
          width: 200,
          height: 100,
          unoptimized: true,
          priority: true,
        }),
      ),
    );
    expect(unoptImg).toContain('fetchpriority="high"');
    expect(unoptImg).not.toContain("fetchPriority=");

    // Custom loader image
    const loaderImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "loader",
          src: "/hero.png",
          width: 200,
          height: 100,
          loader: ({ src, width }) => `https://cdn.example.com${src}?w=${width}`,
          priority: true,
        }),
      ),
    );
    expect(loaderImg).toContain('fetchpriority="high"');
    expect(loaderImg).not.toContain("fetchPriority=");

    // Remote fill image
    const remoteFillImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "remote fill",
          src: "https://images.unsplash.com/photo-fill",
          fill: true,
          priority: true,
        }),
      ),
    );
    expect(remoteFillImg).toContain('fetchpriority="high"');
    expect(remoteFillImg).not.toContain("fetchPriority=");

    // Without priority or fetchPriority, neither attribute is rendered
    const plainImg = extractImgTag(
      ReactDOMServer.renderToString(
        React.createElement(Image, {
          alt: "plain",
          src: "/plain.png",
          width: 100,
          height: 100,
        }),
      ),
    );
    expect(plainImg).not.toMatch(/fetchpriority=/i);

    errorSpy.mockRestore();
  });
});

describe("Vite production build of next/image against React 18 ESM", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function buildAndRenderImage(reactVersion: 18 | 19) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `vinext-image-react${reactVersion}-`));
    tempDirs.push(tmpDir);

    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));

    // Strict ESM React shim: React 18 deliberately omits `use`, React 19 exports it.
    const reactShimPath = path.join(tmpDir, "react-shim.js");
    fs.writeFileSync(
      reactShimPath,
      [
        `export function forwardRef(render) { return { $$typeof: Symbol.for("react.forward_ref"), render }; }`,
        `export function useCallback(fn) { return fn; }`,
        `export function useEffect() {}`,
        `export function useLayoutEffect() {}`,
        `export function useRef(initial) { return { current: initial }; }`,
        `export function useState(initial) { return [typeof initial === "function" ? initial() : initial, () => {}]; }`,
        `export function createElement(type, props, ...children) { return { type, props: { ...props, children } }; }`,
        ...(reactVersion === 19 ? [`export function use(value) { return value; }`] : []),
        `const React = {`,
        `  forwardRef,`,
        `  useCallback,`,
        `  useEffect,`,
        `  useLayoutEffect,`,
        `  useRef,`,
        `  useState,`,
        `  createElement,`,
        ...(reactVersion === 19 ? [`  use,`] : []),
        `};`,
        `export default React;`,
      ].join("\n"),
    );

    const jsxRuntimeShimPath = path.join(tmpDir, "jsx-runtime-shim.js");
    fs.writeFileSync(
      jsxRuntimeShimPath,
      [
        `export const Fragment = Symbol.for("react.fragment");`,
        `export function jsx(type, props) { return { type, props }; }`,
        `export const jsxs = jsx;`,
        `export const jsxDEV = jsx;`,
      ].join("\n"),
    );

    // Strict ESM react-dom shim: React 18 omits `preload`, React 19 exports it.
    const reactDomShimPath = path.join(tmpDir, "react-dom-shim.js");
    fs.writeFileSync(
      reactDomShimPath,
      [
        `export const preloadCalls = [];`,
        ...(reactVersion === 19
          ? [`export function preload(href, options) { preloadCalls.push({ href, options }); }`]
          : []),
        `const ReactDOM = {`,
        ...(reactVersion === 19 ? [`  preload,`] : []),
        `};`,
        `export default ReactDOM;`,
      ].join("\n"),
    );

    const entryPath = path.join(tmpDir, "entry.tsx");
    fs.writeFileSync(
      entryPath,
      [
        `import Image from "next/image";`,
        `import { preloadCalls } from "react-dom";`,
        `function renderElement(el) {`,
        `  if (!el || typeof el !== "object") return el;`,
        `  if (typeof el.type === "object" && el.type && typeof el.type.render === "function") {`,
        `    return renderElement(el.type.render(el.props, null));`,
        `  }`,
        `  if (typeof el.type === "function") {`,
        `    return renderElement(el.type(el.props));`,
        `  }`,
        `  return el;`,
        `}`,
        `export function renderSamples() {`,
        `  preloadCalls.length = 0;`,
        `  const local = renderElement(<Image src="/hero.png" alt="local" width={800} height={600} priority />);`,
        `  const remote = renderElement(<Image src="https://images.unsplash.com/photo-1" alt="remote" width={400} height={300} priority />);`,
        `  const remoteLow = renderElement(<Image src="https://images.unsplash.com/photo-2" alt="remote-low" width={400} height={300} fetchPriority="low" />);`,
        `  return {`,
        `    localProps: local.props,`,
        `    remoteProps: remote.props,`,
        `    remoteLowProps: remoteLow.props,`,
        `    preloadCalls: [...preloadCalls],`,
        `  };`,
        `}`,
      ].join("\n"),
    );

    const outDir = path.join(tmpDir, "dist");
    const warnings: Rollup.RollupLog[] = [];

    await build({
      root: tmpDir,
      configFile: false,
      logLevel: "silent",
      resolve: {
        alias: [
          { find: /^next\/image$/, replacement: IMAGE_SHIM_PATH },
          { find: /^react\/jsx-runtime$/, replacement: jsxRuntimeShimPath },
          { find: /^react\/jsx-dev-runtime$/, replacement: jsxRuntimeShimPath },
          { find: /^react-dom$/, replacement: reactDomShimPath },
          { find: /^react$/, replacement: reactShimPath },
        ],
      },
      build: {
        outDir,
        minify: false,
        lib: {
          entry: entryPath,
          formats: ["es"],
          fileName: () => "bundle.mjs",
        },
        rolldownOptions: {
          onwarn(warning) {
            warnings.push(warning);
          },
        },
      },
    });

    const missingExportWarnings = warnings.filter(
      (w) =>
        w.code === "MISSING_EXPORT" ||
        w.code === "IMPORT_IS_UNDEFINED" ||
        /not exported/i.test(w.message),
    );
    expect(missingExportWarnings).toEqual([]);

    const bundlePath = path.join(outDir, "bundle.mjs");
    const bundleCode = fs.readFileSync(bundlePath, "utf-8");
    expect(bundleCode).not.toMatch(/import\s*\{[^}]*\buse\b[^}]*\}\s*from\s*["']react["']/);

    const mod = (await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)) as {
      renderSamples: () => {
        localProps: Record<string, unknown>;
        remoteProps: Record<string, unknown>;
        remoteLowProps: Record<string, unknown>;
        preloadCalls: Array<{ href: string; options: Record<string, unknown> }>;
      };
    };

    return mod.renderSamples();
  }

  it("compiles cleanly with React 18 (no `use` export) and emits lowercase fetchpriority", async () => {
    const { localProps, remoteProps, remoteLowProps, preloadCalls } = await buildAndRenderImage(18);

    expect(localProps.fetchpriority).toBe("high");
    expect(localProps.fetchPriority).toBeUndefined();

    expect(remoteProps.fetchpriority).toBe("high");
    expect(remoteProps.fetchPriority).toBeUndefined();

    expect(remoteLowProps.fetchpriority).toBe("low");
    expect(remoteLowProps.fetchPriority).toBeUndefined();

    expect(preloadCalls).toEqual([]);
  });

  it("compiles cleanly with React 19 (`use` exported) and emits camelCase fetchPriority", async () => {
    const { localProps, remoteProps, remoteLowProps, preloadCalls } = await buildAndRenderImage(19);

    expect(localProps.fetchPriority).toBe("high");
    expect(localProps.fetchpriority).toBeUndefined();

    expect(remoteProps.fetchPriority).toBe("high");
    expect(remoteProps.fetchpriority).toBeUndefined();

    expect(remoteLowProps.fetchPriority).toBe("low");
    expect(remoteLowProps.fetchpriority).toBeUndefined();

    expect(preloadCalls).toHaveLength(2);
    expect(preloadCalls[0]?.options.fetchPriority).toBe("high");
    expect(preloadCalls[1]?.options.fetchPriority).toBe("high");
  });
});
