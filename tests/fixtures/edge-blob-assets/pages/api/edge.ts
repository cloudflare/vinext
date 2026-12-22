// Ported from Next.js: test/e2e/edge-compiler-can-import-blob-assets/app/pages/api/edge.js
// https://github.com/vercel/next.js/blob/canary/test/e2e/edge-compiler-can-import-blob-assets/app/pages/api/edge.js
//
// An edge API route fetches files it references with
// `new URL("<path>", import.meta.url)`. Next.js emits each file with the edge
// function and serves it from `fetch` (server/web/sandbox/fetch-inline-assets.ts).
// The remote-URL handlers are left out: they need the network.
export const config = { runtime: "edge" };

type NextRequestLike = Request & { nextUrl: { searchParams: URLSearchParams } };

const handlers = new Map<string, () => Promise<Response>>([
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
    "from-node-module",
    async () => {
      const url = new URL("my-pkg/hello/world.json", import.meta.url);
      return fetch(url);
    },
  ],
  [
    // Opted out of bundling, as webpack and Turbopack read the comment: the
    // URL stays as written.
    "ignored",
    async () => {
      let protocol = "unresolved";
      try {
        protocol = new URL(/* webpackIgnore: true */ "../../src/text-file.txt", import.meta.url)
          .protocol;
      } catch {}
      return new Response(protocol);
    },
  ],
]);

export default async function handler(req: NextRequestLike): Promise<Response> {
  const run = handlers.get(req.nextUrl.searchParams.get("handler") ?? "");
  if (!run) return new Response("Invalid handler", { status: 400 });
  return run();
}
