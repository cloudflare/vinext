/**
 * A loader rule takes an image from vinext's static image import, as
 * Turbopack matches its loader rules before its static image rules
 * (turbopack/crates/turbopack/src/module_options/mod.rs, Next.js 16.4.6).
 * Static images keep transforming when no rule applies, including in unit
 * harnesses that call the hook before the config resolves (the
 * `nextConfig.webpackLoaderRules` crash of cloudflare/vinext#2348).
 */
import path from "node:path";
import { toSlash } from "pathslash";
import type { Environment, Plugin } from "vite";
import { describe, expect, it } from "vite-plus/test";
import type { TurbopackRule } from "../packages/vinext/src/config/next-config.js";
import vinext from "../packages/vinext/src/index.js";
import {
  createWebpackLoadersPlugin,
  type WebpackLoaderRules,
} from "../packages/vinext/src/plugins/webpack-loaders.js";

const IMAGES_DIR = path.resolve(import.meta.dirname, "./fixtures/images");
const PAGE = path.join(IMAGES_DIR, "page.tsx");
const PNG = toSlash(path.join(IMAGES_DIR, "test-4x3.png"));

function environment(consumer: "client" | "server"): Environment {
  return {
    name: consumer === "client" ? "client" : "rsc",
    mode: "build",
    config: { consumer },
  } as unknown as Environment;
}

function plugin(
  turbopackRules: TurbopackRule[],
  webpackRules: WebpackLoaderRules = { client: [], server: [] },
) {
  return createWebpackLoadersPlugin({
    getRoot: () => IMAGES_DIR,
    getTurbopackRules: () => turbopackRules,
    getWebpackRules: () => webpackRules,
    getTranspiledPackages: () => [],
    onAsset: () => {},
    loadAssetUrl: () => "",
    getEmptyAliases: () => [],
  });
}

const rule = (glob: string, extra: Partial<TurbopackRule> = {}): TurbopackRule => ({
  glob,
  loaders: [{ loader: "./svg-loader.cjs", options: {} }],
  as: "*.js",
  condition: undefined,
  type: null,
  ...extra,
});

describe("static image imports and loader rules", () => {
  it("still transforms a static image import before the config resolves", async () => {
    const imagePlugin = (vinext() as Plugin[]).find((p) => p.name === "vinext:image-imports")!;
    const hook = imagePlugin.transform as { handler: Function } | Function;
    const transform = typeof hook === "function" ? hook : hook.handler;
    // `this` has no environment and vinext's config never resolved.
    const result = await transform.call(imagePlugin, `import hero from './test-4x3.png';`, PAGE);
    expect(result?.code).toContain(`${PNG}?vinext-image-url`);
  });

  it("applies only when a rule matches the image", () => {
    expect(plugin([]).api.ruleApplies(environment("server"), PNG, PAGE)).toBe(false);
    // No rules: an environment is never needed.
    expect(plugin([]).api.ruleApplies(undefined as never, PNG, PAGE)).toBe(false);
    expect(plugin([rule("*.png")]).api.ruleApplies(environment("server"), PNG, PAGE)).toBe(true);
    expect(plugin([rule("*.svg")]).api.ruleApplies(environment("server"), PNG, PAGE)).toBe(false);
    // A rule with only a module type takes the image too.
    expect(
      plugin([rule("*.png", { loaders: [], as: null, type: "asset" })]).api.ruleApplies(
        environment("server"),
        PNG,
        PAGE,
      ),
    ).toBe(true);
    // Conditions are per environment.
    const browserOnly = plugin([rule("*.png", { condition: "browser" })]);
    expect(browserOnly.api.ruleApplies(environment("client"), PNG, PAGE)).toBe(true);
    expect(browserOnly.api.ruleApplies(environment("server"), PNG, PAGE)).toBe(false);
  });

  it("matches webpack() rules with the importing module as the issuer", () => {
    const rules = [{ test: /\.png$/, issuer: /\.tsx$/, use: ["./svgr-loader.cjs"] }];
    const withRules = plugin([], { client: rules, server: [] });
    expect(withRules.api.ruleApplies(environment("client"), PNG, PAGE)).toBe(true);
    expect(withRules.api.ruleApplies(environment("client"), PNG, "/app/styles.css")).toBe(false);
    expect(withRules.api.ruleApplies(environment("server"), PNG, PAGE)).toBe(false);
  });
});
