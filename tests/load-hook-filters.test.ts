import { describe, expect, it } from "vite-plus/test";
import type { Plugin } from "vite";
import vinext from "../packages/vinext/src/index.js";
import { APP_FIXTURE_DIR } from "./helpers.js";

// Each of these load hooks only answers its own virtual ids, so a native
// filter lets Rolldown skip the JS call for every other module of the build.
// The filter must admit every id the handler answers and nothing else.
const cases: Array<{ plugin: string; admits: string[] }> = [
  { plugin: "vinext:next-cjs-views", admits: ["\0virtual:next-cjs-view:script"] },
  {
    plugin: "vinext:font-owner-manifest",
    admits: [
      "\0virtual:vinext-font-owner-manifest",
      "\0virtual:vinext-font-owners?route=/a",
      "\0virtual:vinext-font-owners?routeless",
    ],
  },
  {
    plugin: "vinext:pages-font-owner-manifest",
    admits: [
      "\0virtual:vinext-pages-font-owner-manifest",
      "\0virtual:vinext-pages-font-owners?page=/a",
    ],
  },
  { plugin: "vinext:action-owner-manifest", admits: ["\0virtual:vinext-action-owner-manifest"] },
  {
    plugin: "vinext:layout-owned-global-css",
    admits: ["\0vinext:layout-owned-global-css/0123abcd.css"],
  },
  { plugin: "vinext:external-next-shims", admits: ["\0virtual:vinext-external-next-shims"] },
  {
    plugin: "vinext:require-condition-resolution",
    admits: ["/app/node_modules/x/index.cjs.vinext-require.js", "/a/b.json.vinext-require.json"],
  },
  { plugin: "vinext:css-data-url", admits: ["\0vinext-data-css/abc.module.css"] },
  {
    plugin: "vinext:image-imports",
    admits: ["\0vinext-image-url:/app/a.png", "\0vinext-image-meta:/app/a.png"],
  },
];

const ordinary = [
  "/app/page.tsx",
  "/app/node_modules/react/index.js",
  "\0virtual:vinext-rsc-entry",
  "\0virtual:vinext-font-owner-manifest-extra",
  "\0virtual:vinext-action-owner-manifest?x",
  "\0virtual:vinext-external-next-shims/x",
  "/app/globals.css",
];

describe("load hook filters", () => {
  // An App Router project registers the owner manifest plugins too.
  const plugins = (vinext({ appDir: APP_FIXTURE_DIR }) as Plugin[]).flat(Infinity as 1) as Plugin[];

  it.each(cases)("$plugin admits only its own ids", ({ plugin: name, admits }) => {
    const plugin = plugins.find((candidate) => candidate?.name === name);
    expect(plugin, name).toBeDefined();
    const load = plugin!.load as { filter?: { id?: RegExp }; handler?: Function };
    expect(typeof load.handler).toBe("function");
    const filter = load.filter?.id;
    expect(filter).toBeInstanceOf(RegExp);
    for (const id of admits) expect(filter!.test(id), id).toBe(true);
    for (const id of ordinary) expect(filter!.test(id), id).toBe(false);
  });
});
