/**
 * vinext:rsc-react-dom-server recognizes react-dom's files by the package's
 * `package.json`, not by a `node_modules/react-dom/` path. With Vite's default
 * `preserveSymlinks: false`, a linked react-dom resolves to its own directory,
 * which has no such path, and its Fizz entries must still load the real build
 * with a client React. tests/fixtures/linked-react-dom lays out such packages
 * outside any node_modules. The end-to-end behaviour is covered by
 * tests/app-route-handler-react-dom-server.test.ts.
 */
import path from "node:path";
import { toSlash } from "pathslash";
import type { Plugin } from "vite";
import { describe, expect, it } from "vite-plus/test";
import {
  createRscFizzOptimizeDepsPlugin,
  createRscFizzResolvePlugin,
} from "../packages/vinext/src/plugins/rsc-react-dom-server.js";

const LINKED = path.resolve(import.meta.dirname, "./fixtures/linked-react-dom");
const REACT_DOM = path.join(LINKED, "react-dom");
const REACT = path.join(LINKED, "react");
const APP_FILE = path.join(LINKED, "app/route.ts");

function canonical(file: string): string {
  return toSlash(file);
}

type ResolveHandler = (
  this: unknown,
  id: string,
  importer: string | undefined,
  options: object,
) => Promise<string | undefined | void>;

/** Calls `plugin`'s resolveId as the RSC environment would, with the linked packages. */
function resolveWith(plugin: Plugin) {
  const hook = plugin.resolveId as { handler: ResolveHandler; filter: { id: RegExp } };
  const context = {
    environment: { name: "rsc", config: { resolve: { conditions: ["react-server", "node"] } } },
    async resolve(id: string) {
      if (id === "react-dom/package.json") return { id: path.join(REACT_DOM, "package.json") };
      if (id === "react/package.json") return { id: path.join(REACT, "package.json") };
      return null;
    },
  };
  return async (id: string, importer?: string) => {
    if (!hook.filter.id.test(id)) return undefined;
    return (await hook.handler.call(context, id, importer, {})) ?? undefined;
  };
}

const resolvers = {
  build: resolveWith(createRscFizzResolvePlugin(() => "node")),
  "dependency optimizer": resolveWith(createRscFizzOptimizeDepsPlugin(() => "node")),
};

describe.each(Object.entries(resolvers))("a linked react-dom, in the %s", (_, resolve) => {
  it("resolves the Fizz entries to the real build", async () => {
    expect(await resolve("react-dom/server", APP_FILE)).toBe(
      canonical(path.join(REACT_DOM, "server.node.js")),
    );
    expect(await resolve("react-dom/server.edge", APP_FILE)).toBe(
      canonical(path.join(REACT_DOM, "server.edge.js")),
    );
    expect(await resolve("react-dom/static", APP_FILE)).toBe(
      canonical(path.join(REACT_DOM, "static.node.js")),
    );
  });

  it("leaves explicit .node and .bun builds to the react-server stubs, as Next.js does", async () => {
    for (const id of ["react-dom/server.node", "react-dom/server.bun", "react-dom/static.node"]) {
      expect(await resolve(id, APP_FILE)).toBeUndefined();
    }
  });

  it("replaces react-dom's react-server stubs with the real build", async () => {
    expect(await resolve(path.join(REACT_DOM, "server.react-server.js"))).toBe(
      canonical(path.join(REACT_DOM, "server.node.js")),
    );
    expect(await resolve(path.join(REACT_DOM, "static.react-server.js"))).toBe(
      canonical(path.join(REACT_DOM, "static.node.js")),
    );
  });

  it("leaves files named like the stubs in other packages alone", async () => {
    expect(await resolve(path.join(LINKED, "other/server.react-server.js"))).toBeUndefined();
  });

  it("gives react-dom's client builds a client React", async () => {
    const fizz = path.join(REACT_DOM, "cjs/react-dom-server.node.development.js");
    expect(await resolve("react", fizz)).toBe(canonical(path.join(REACT, "index.js")));
    expect(await resolve("react", path.join(REACT_DOM, "server.node.js"))).toBe(
      canonical(path.join(REACT, "index.js")),
    );
  });

  it("keeps the react-server React for everything else", async () => {
    expect(await resolve("react", APP_FILE)).toBeUndefined();
    expect(
      await resolve("react", path.join(REACT_DOM, "cjs/react-dom.react-server.development.js")),
    ).toBeUndefined();
    expect(
      await resolve("react", path.join(LINKED, "other/server.react-server.js")),
    ).toBeUndefined();
  });
});
