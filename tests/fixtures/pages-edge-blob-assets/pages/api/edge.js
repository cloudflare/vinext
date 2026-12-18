"use strict";
// Ported from Next.js: test/e2e/edge-compiler-can-import-blob-assets/app/pages/api/edge.js
// https://github.com/vercel/next.js/blob/canary/test/e2e/edge-compiler-can-import-blob-assets/app/pages/api/edge.js
//
// An edge API route that resolves a file with
// `new URL("<path>", import.meta.url)` and fetches it at runtime. The
// "script-file" and "guessed-url" handlers are vinext's own additions, and the
// directive above checks the transform keeps the directive prologue first.
export const config = { runtime: "edge" };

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
    "from-node-module",
    async () => {
      const url = new URL("my-pkg/hello/world.json", import.meta.url);
      return fetch(url);
    },
  ],
]);

const defaultHandler = async () => new Response("Invalid handler", { status: 400 });

export default async (req) => {
  const handlerName = req.nextUrl.searchParams.get("handler");
  const handler = handlers.get(handlerName) || defaultHandler;
  return handler();
};
