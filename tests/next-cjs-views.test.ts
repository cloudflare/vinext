/**
 * `require("next/xyz")` reads the CommonJS view Next.js's entry exposes
 * (test/e2e/app-dir/app-esm-js, "should preserve ... API exports for ESM and
 * CommonJS imports", Next.js 16.4.6), instead of vite-plugin-commonjs's
 * `ns.default || ns` of the ESM shim.
 */
import vm from "node:vm";
import { describe, expect, it } from "vite-plus/test";
import type { Plugin } from "vite";
import {
  createNextCjsViewsPlugin,
  nextCjsEntryName,
  nextCjsViewModule,
  nextCjsViewShape,
} from "../packages/vinext/src/plugins/next-cjs-views.js";

/** Runs the view module against `ns` and returns its default export. */
function requireView(
  entry: string,
  ns: Record<string, unknown>,
  reactServer = false,
): Record<string, unknown> {
  const code = nextCjsViewModule(entry, nextCjsViewShape(entry, reactServer));
  const body = code
    .replace(/^import \* as ns from "[^"]+";\n/, "")
    .replace(/export default view;\n$/, "return view;");
  const run = vm.runInThisContext(`(function (ns) {\n${body}\n})`) as (
    ns: object,
  ) => Record<string, unknown>;
  return run(ns);
}

/** The keys `describeEntry` compares: ESM named exports missing from the CommonJS view. */
function missingFromCjs(ns: Record<string, unknown>, view: object): string[] {
  return Object.keys(ns).filter((key) => key !== "default" && !(key in Object(view)));
}

describe("next/* CommonJS views", () => {
  it("makes a default function the module, carrying every export, like Next's interop", () => {
    function dynamic() {}
    const ns = { default: dynamic, noSSR: () => {}, flushPreloads: () => {} };
    const view = requireView("dynamic", ns);
    expect(view).toBe(dynamic);
    expect(typeof view).toBe("function");
    expect(view.default).toBe(view);
    expect(view.__esModule).toBe(true);
    expect(missingFromCjs(ns, view)).toEqual([]);
  });

  it("does the same for a default object (next/link's forwardRef component)", () => {
    const Link = { $$typeof: Symbol.for("react.forward_ref"), render() {} };
    const ns = { default: Link, useLinkStatus: () => {} };
    const view = requireView("link", ns);
    expect(view).toBe(Link);
    expect(view.default).toBe(view);
    expect(missingFromCjs(ns, view)).toEqual([]);
  });

  it("keeps next/cache, next/server and next/headers plain objects without a default", () => {
    const shimDefault = { unstable_cache: () => {} };
    const ns = {
      default: shimDefault,
      unstable_cache: shimDefault.unstable_cache,
      revalidateTag: () => {},
      cacheLife: () => {},
    };
    const view = requireView("cache", ns);
    expect(view).not.toBe(shimDefault);
    expect(Object.keys(view).sort()).toEqual(["cacheLife", "revalidateTag", "unstable_cache"]);
    expect("default" in view).toBe(false);
    expect(view.__esModule).toBeUndefined();

    const headers = requireView("headers", { cookies() {}, headers() {}, draftMode() {} });
    expect(Object.keys(headers).sort()).toEqual(["cookies", "draftMode", "headers"]);
  });

  it("gives next/image and next/document their exports object, default included", () => {
    function Image() {}
    const ns = { default: Image, getImageProps: () => {} };
    const view = requireView("image", ns);
    expect(typeof view).toBe("object");
    expect(view.default).toBe(Image);
    expect(view.getImageProps).toBe(ns.getImageProps);
    expect(view.__esModule).toBe(true);
    expect(missingFromCjs(ns, view)).toEqual([]);
  });

  it("leaves an entry without a default (next/navigation) as its exports", () => {
    const ns = { redirect: () => {}, notFound: () => {} };
    const view = requireView("navigation", ns);
    expect(Object.keys(view).sort()).toEqual(["notFound", "redirect"]);
    expect("default" in view).toBe(false);
  });

  it("keeps a facade's default object out of an entry without a default (next/constants)", () => {
    // The public facade of a CommonJS entry exports a default object, the
    // `module.exports` an ESM import gets from Turbopack; `require()` is the
    // exports object, without `default` (shims/next/navigation.ts).
    const PHASE_TEST = "phase-test";
    const ns = { default: { PHASE_TEST }, PHASE_TEST };
    const view = requireView("constants", ns);
    expect(Object.keys(view)).toEqual(["PHASE_TEST"]);
    expect("default" in view).toBe(false);
    expect(view.__esModule).toBe(true);
  });

  it("keeps a binding assigned later live (next/client's router)", () => {
    // Next.js assigns `router` during hydration (packages/next/src/client/index.tsx:953)
    // and its compiled exports are getters, so require() sees the assignment.
    let router: object | undefined;
    const ns = {
      get router() {
        return router;
      },
      version: "16.4.6",
    };
    const view = requireView("client", ns as unknown as Record<string, unknown>);
    expect(view.router).toBeUndefined();
    router = {};
    expect(view.router).toBe(router);
    expect(Object.keys(view).sort()).toEqual(["router", "version"]);
  });

  it('treats Next\'s "use client" entries as objects in the react-server layer', () => {
    function Form() {}
    const ns = { default: Form };
    expect(typeof requireView("form", ns, true)).toBe("object");
    expect(requireView("form", { default: function Form2() {} }, false).default).toBeTypeOf(
      "function",
    );
    expect(nextCjsViewShape("script", true)).toBe("exports");
    expect(nextCjsViewShape("link", true)).toBe("interop");
  });

  it("picks the react-server view by the layer's condition, not the environment name", () => {
    const plugin = createNextCjsViewsPlugin() as Plugin & {
      load: { handler: (this: { environment: object }, id: string) => string | undefined };
    };
    const load = (conditions: string[]) =>
      plugin.load.handler.call(
        { environment: { name: "rsc", config: { resolve: { conditions } } } },
        "\0virtual:next-cjs-view:script",
      );
    // @vitejs/plugin-rsc's App Router RSC environment.
    expect(load(["react-server", "node"])).toContain('const shape = "exports";');
    // A Pages-only Workers build names its server environment "rsc" too.
    expect(load(["workerd", "worker"])).toContain('const shape = "interop";');
  });

  it("names only Next's CommonJS entries, with or without .js", () => {
    expect(nextCjsEntryName("next/link")).toBe("link");
    expect(nextCjsEntryName("next/link.js")).toBe("link");
    expect(nextCjsEntryName("next/legacy/image")).toBe("legacy/image");
    expect(nextCjsEntryName("next/compat/router.js")).toBe("compat/router");
    expect(nextCjsEntryName("next/dist/client/link")).toBeNull();
    expect(nextCjsEntryName("next/font/google")).toBeNull();
  });

  it("rewrites literal require() of an entry to its view", () => {
    const plugin = createNextCjsViewsPlugin(() => undefined) as Plugin & {
      transform: { handler: (code: string, id: string) => { code: string } | null };
    };
    const code = [
      'const link = require("next/link.js");',
      "const cache = require('next/cache');",
      'const internal = require("next/dist/client/link");',
      "function local(require) { return require('next/head'); }",
    ].join("\n");
    const result = plugin.transform.handler(code, "/app/lib/api-exports.js");
    expect(result?.code).toContain('require("virtual:next-cjs-view:link")');
    expect(result?.code).toContain('require("virtual:next-cjs-view:cache")');
    expect(result?.code).toContain('require("next/dist/client/link")');
    expect(result?.code).toContain("require('next/head')");
    expect(plugin.transform.handler(code, "/app/node_modules/lib/index.js")).toBeNull();
  });
});
