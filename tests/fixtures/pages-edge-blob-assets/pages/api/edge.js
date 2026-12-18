"use strict";
// Ported from Next.js: test/e2e/edge-compiler-can-import-blob-assets/app/pages/api/edge.js
// https://github.com/vercel/next.js/blob/canary/test/e2e/edge-compiler-can-import-blob-assets/app/pages/api/edge.js
//
// An edge API route that resolves a file with
// `new URL("<path>", import.meta.url)` and fetches it at runtime. The
// "script-file", "guessed-url", "vite-ignore", "query-and-hash", "own-binding",
// "mdx-file" and "from-dependency-module" handlers are vinext's own additions. tests/server-asset-urls.test.ts checks
// the directive above stays first.
import { fetchWorld } from "my-pkg/fetch-world.js";
import { textFileUrl } from "../../src/asset-url.mdx";

export const config = { runtime: "edge" };

// A module-scope binding named like the ones the transform generates: the
// transform must not declare a second binding of the same name.
const __vinext_server_asset_0 = "own binding";

const handlers = new Map([
  [
    "text-file",
    async () => {
      const url = new URL("../../src/text-file.txt", import.meta.url);
      return fetch(url);
    },
  ],
  [
    "image-file",
    async () => {
      const url = new URL("../../src/vercel.png", import.meta.url);
      return fetch(url);
    },
  ],
  [
    "script-file",
    async () => {
      const url = new URL("../../src/payload.js", import.meta.url);
      return fetch(url);
    },
  ],
  [
    "guessed-url",
    async () => {
      // The file's URL without the content hash the rewrite adds.
      const url = new URL("../../src/text-file.txt", import.meta.url);
      const guessed = `file://${url.pathname}`;
      return fetch(guessed).then(
        () => new Response("served"),
        () => new Response("refused"),
      );
    },
  ],
  [
    "vite-ignore",
    async () => {
      // `@vite-ignore` opts out of the rewrite, as in Vite's client transform.
      // The rewritten URL always parses and carries the content hash; left as
      // it was, it has no query, or throws where `import.meta.url` is no
      // valid base (Workers).
      let url;
      try {
        url = new URL(/* @vite-ignore */ "../../src/text-file.txt", import.meta.url);
      } catch {
        return new Response("ignored");
      }
      return new Response(url.search === "" ? "ignored" : "rewritten");
    },
  ],
  [
    "query-and-hash",
    async () => {
      // A query or hash after the path still names the file, as with
      // webpack's `url` dependency in Next.js's edge compiler.
      const withQuery = await fetch(new URL("../../src/text-file.txt?v=1", import.meta.url));
      const withHash = await fetch(new URL("../../src/text-file.txt#top", import.meta.url));
      return new Response(`${await withQuery.text()}|${await withHash.text()}`);
    },
  ],
  ["own-binding", async () => new Response(__vinext_server_asset_0)],
  // The URL is built in a compiled MDX module.
  ["mdx-file", async () => fetch(textFileUrl)],
  [
    "from-node-module",
    async () => {
      const url = new URL("my-pkg/hello/world.json", import.meta.url);
      return fetch(url);
    },
  ],
  // The URL is built in a dependency module.
  ["from-dependency-module", async () => fetchWorld()],
]);

const defaultHandler = async () => new Response("Invalid handler", { status: 400 });

export default async (req) => {
  const handlerName = req.nextUrl.searchParams.get("handler");
  const handler = handlers.get(handlerName) || defaultHandler;
  return handler();
};
