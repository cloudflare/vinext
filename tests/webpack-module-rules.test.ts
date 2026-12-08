/**
 * The `webpack()` callback's `module.rules` give a module the loader chain
 * webpack 5's RuleSet would (lib/rules/RuleSetCompiler.js), and vinext only
 * keeps them when the config has no Turbopack config, as `next build` with
 * Turbopack ignores them (packages/next/src/lib/turbopack-warning.ts in
 * Next.js 16.4.6). Started in cloudflare/vinext#2348.
 */
import { describe, expect, it } from "vite-plus/test";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import { matchWebpackRules } from "../packages/vinext/src/plugins/webpack-module-rules.js";

const svg = { resourcePath: "/app/icon.svg", resourceQuery: "", issuers: ["/app/page.tsx"] };

function loaders(rules: unknown[], input = svg): string[] | null {
  return matchWebpackRules(rules, input)?.items.map((item) => item.loader) ?? null;
}

describe("matchWebpackRules", () => {
  it("matches test, include and exclude against the resource path", () => {
    expect(loaders([{ test: /\.svg$/, use: ["a"] }])).toEqual(["a"]);
    expect(loaders([{ test: /\.png$/, use: ["a"] }])).toBeNull();
    expect(loaders([{ test: /\.svg$/, include: "/app", use: ["a"] }])).toEqual(["a"]);
    expect(loaders([{ test: /\.svg$/, include: "/lib", use: ["a"] }])).toBeNull();
    expect(loaders([{ test: /\.svg$/, exclude: /icon/, use: ["a"] }])).toBeNull();
    expect(loaders([{ test: [/\.png$/, /\.svg$/], use: ["a"] }])).toEqual(["a"]);
    expect(loaders([{ test: { and: [/\.svg$/, { not: /logo/ }] }, use: ["a"] }])).toEqual(["a"]);
    expect(loaders([{ test: {}, use: ["a"] }])).toBeNull();
  });

  it("requires a parent rule's conditions before its nested rules apply", () => {
    const rules = [{ test: /\.svg$/, rules: [{ use: ["nested"] }] }];
    expect(loaders(rules)).toEqual(["nested"]);
    expect(loaders(rules, { ...svg, resourcePath: "/app/page.tsx" })).toBeNull();
  });

  it("applies only the first matching oneOf child, after the rule's own loaders", () => {
    const rules = [
      {
        test: /\.svg$/,
        use: ["own"],
        oneOf: [{ resourceQuery: /url/, use: ["url"] }, { use: ["first"] }, { use: ["second"] }],
      },
    ];
    // webpack runs loaders right to left: `first`, then `own`.
    expect(loaders(rules)).toEqual(["own", "first"]);
  });

  it("orders a chain like webpack: post, normal, then pre loaders", () => {
    const rules = [
      { test: /\.svg$/, enforce: "pre", use: ["pre"] },
      { test: /\.svg$/, use: ["normal-a"] },
      { test: /\.svg$/, enforce: "post", use: ["post"] },
      { test: /\.svg$/, loader: "normal-b", options: { b: true } },
    ];
    expect(loaders(rules)).toEqual(["post", "normal-a", "normal-b", "pre"]);
    expect(matchWebpackRules(rules, svg)?.items[2]?.options).toEqual({ b: true });
  });

  it("matches resourceQuery and issuer conditions", () => {
    const rules = [
      { test: /\.svg$/, resourceQuery: /react/, use: ["query"] },
      { test: /\.svg$/, issuer: /\.tsx$/, use: ["issuer"] },
    ];
    const match = matchWebpackRules(rules, { ...svg, resourceQuery: "?react" });
    expect(match?.items.map((item) => item.loader)).toEqual(["query", "issuer"]);
    expect(match?.matchedResourceQuery).toBe(true);
    expect(
      loaders(rules, { resourcePath: "/app/icon.svg", resourceQuery: "?url", issuers: ["/a.css"] }),
    ).toBeNull();
    // An issuer condition holds when any importer of the shared module matches.
    expect(loaders(rules, { ...svg, issuers: ["/app/a.css", "/app/page.tsx"] })).toEqual([
      "issuer",
    ]);
    // Without a known importer, only a negated issuer condition can hold.
    expect(loaders(rules, { ...svg, issuers: [] })).toBeNull();
  });

  it("drops the loaders vinext replaces and keeps the user's from a mixed chain", () => {
    const rules = [
      { test: /\.svg$/, use: ["next-babel-loader", "./custom-mdx-frontmatter-loader.cjs"] },
      { test: /\.mdx$/, use: [{ loader: "@next/mdx/mdx-js-loader" }] },
    ];
    expect(loaders(rules)).toEqual(["./custom-mdx-frontmatter-loader.cjs"]);
    expect(loaders(rules, { ...svg, resourcePath: "/app/page.mdx" })).toBeNull();
  });

  it("reads options from a loader string's query and calls a use function", () => {
    const match = matchWebpackRules(
      [
        { test: /\.svg$/, use: ['json-loader?{"a":1}', "query-loader?b=2"] },
        {
          test: /\.svg$/,
          use: (info: { resourceQuery: string }) => [
            { loader: "fn-loader", options: { query: info.resourceQuery } },
          ],
        },
      ],
      { ...svg, resourceQuery: "?x" },
    );
    expect(match?.items).toEqual([
      { loader: "json-loader", options: { a: 1 } },
      { loader: "query-loader", options: { b: "2" } },
      { loader: "fn-loader", options: { query: "?x" } },
    ]);
  });

  it("throws on a malformed JSON loader query, as webpack's getOptions does", () => {
    expect(() => matchWebpackRules([{ test: /\.svg$/, use: ["json-loader?{a:1}"] }], svg)).toThrow(
      /Cannot parse string options of loader "json-loader\?\{a:1\}"/,
    );
  });

  it("skips a rule with a condition vinext cannot match", () => {
    expect(loaders([{ test: /\.svg$/, mimetype: "image/svg+xml", use: ["a"] }])).toBeNull();
  });
});

describe("resolveNextConfig loader rules", () => {
  const webpack = (config: { module: { rules: unknown[] } }) => {
    config.module.rules.push({ test: /\.svg$/, use: ["./svg-loader.cjs"] });
    return config;
  };

  it("keeps the webpack() rules when there is no Turbopack config", async () => {
    const resolved = await resolveNextConfig({ webpack });
    expect(resolved.webpackLoaderRules.client).toHaveLength(1);
    expect(resolved.webpackLoaderRules.server).toHaveLength(1);
    expect(resolved.turbopackRules).toEqual([]);
  });

  it("drops the webpack() rules when there is a Turbopack config", async () => {
    for (const config of [
      { webpack, turbopack: {} },
      { webpack, turbopack: { rules: { "*.svg": { loaders: ["./svg-loader.cjs"], as: "*.js" } } } },
      { webpack, experimental: { turbopackFileSystemCacheForDev: true } },
    ]) {
      const resolved = await resolveNextConfig(config);
      expect(resolved.webpackLoaderRules).toEqual({ client: [], server: [] });
    }
  });

  it("reads turbopack.rules items like Next's serializeTurbopackRules", async () => {
    const resolved = await resolveNextConfig({
      turbopack: {
        rules: {
          "*.svg": { loaders: ["@svgr/webpack"], as: "*.js" },
          "*.txt": [
            "raw-loader",
            { loader: "upper-loader", options: { upper: true } },
            { condition: "browser", loaders: [], type: "raw" },
          ],
          "*.md": { type: "raw" },
          "*.skip": { loaders: [] },
        },
      },
      // Next.js 16.4 does not read the legacy key.
      experimental: { turbo: { rules: { "*.legacy": { loaders: ["legacy-loader"] } } } },
    });
    expect(resolved.turbopackRules).toEqual([
      {
        glob: "*.svg",
        loaders: [{ loader: "@svgr/webpack", options: {} }],
        as: "*.js",
        condition: undefined,
        type: null,
      },
      {
        glob: "*.txt",
        loaders: [{ loader: "raw-loader", options: {} }],
        as: null,
        condition: undefined,
        type: null,
      },
      {
        glob: "*.txt",
        loaders: [{ loader: "upper-loader", options: { upper: true } }],
        as: null,
        condition: undefined,
        type: null,
      },
      { glob: "*.txt", loaders: [], as: null, condition: "browser", type: "raw" },
      { glob: "*.md", loaders: [], as: null, condition: undefined, type: "raw" },
    ]);
  });
});
