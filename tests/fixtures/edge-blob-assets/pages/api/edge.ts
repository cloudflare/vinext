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
    // Directory requests name no file, so they stay as written, also a
    // package directory whose `exports` map has no `./` entry.
    "directory",
    async () => {
      const protocols: string[] = [];
      for (const create of [
        () => new URL("react/", import.meta.url),
        () => new URL("../../src/", import.meta.url),
      ]) {
        let protocol = "unresolved";
        try {
          protocol = create().protocol;
        } catch {}
        protocols.push(protocol);
      }
      return new Response(protocols.join(" "));
    },
  ],
  [
    // A file on disk that the package's `exports` map leaves out: the request
    // names no file the package exposes, so it stays as written.
    "unexported",
    async () => {
      let protocol = "unresolved";
      try {
        protocol = new URL("react/LICENSE", import.meta.url).protocol;
      } catch {}
      return new Response(protocol);
    },
  ],
  [
    // A relative request no file answers, which the project's resolver maps
    // (an alias): it is resolved as a module request, as webpack resolves it.
    "aliased",
    async () => fetch(new URL("./missing-alias.png", import.meta.url)),
  ],
  [
    // A relative request a file next to this route answers, which the
    // project's resolver maps elsewhere (an exact alias): the alias target
    // wins, as webpack and Vite resolve it.
    "aliased-sibling",
    async () => fetch(new URL("./shadowed.png", import.meta.url)),
  ],
  [
    // An alias whose target's path starts with the path of the file next to
    // this route that the request names (`prefix.txt.backup.txt` and
    // `prefix.txt`): the alias target wins, also on Workers, where the
    // Cloudflare plugin resolves a `.txt` file to an external module.
    "aliased-prefix",
    async () => fetch(new URL("./prefix.txt", import.meta.url)),
  ],
  [
    // A bare request that names both a file next to this route
    // (my-pkg/hello/shadowed.json) and a package file: the file next to the
    // route wins, as webpack's `url` dependency resolves with
    // `preferRelative`.
    "bare-sibling",
    async () => fetch(new URL("my-pkg/hello/shadowed.json", import.meta.url)),
  ],
  [
    // The same, for a file at the top of a package the resolver resolves
    // (manifest-pkg has a package.json), whose name starts with `..`: it is
    // still the package's file, which the file next to the route wins over.
    "bare-sibling-dot-dot-name",
    async () => fetch(new URL("manifest-pkg/..schema.json", import.meta.url)),
  ],
  [
    // A bare request a file next to this route answers, naming a package whose
    // `exports` target is invalid, so resolving the package fails: the file
    // next to the route wins, as `preferRelative` never resolves the package.
    "bare-sibling-invalid-package",
    async () => fetch(new URL("invalid-exports-pkg/data.json", import.meta.url)),
  ],
  [
    // A bare request a file next to this route answers, which the project's
    // alias maps elsewhere: the alias, which applies to the request as
    // written, wins.
    "bare-aliased-sibling",
    async () => fetch(new URL("bare-alias.png", import.meta.url)),
  ],
  [
    // A relative request that names no file and that the resolver doesn't
    // map either: it stays as written.
    "missing",
    async () => {
      let protocol = "unresolved";
      try {
        protocol = new URL("./missing.txt", import.meta.url).protocol;
      } catch {}
      return new Response(protocol);
    },
  ],
  [
    // Opted out of bundling by the first argument's leading comments, as
    // Turbopack reads them (each `<name>Ignore: <bool>`, block or line, the
    // last one winning): the URLs stay as written.
    "ignored",
    async () => {
      const protocols: string[] = [];
      for (const create of [
        () => new URL(/* webpackIgnore: true */ "../../src/text-file.txt", import.meta.url),
        () =>
          new URL(
            // turbopackIgnore: true
            "../../src/text-file.txt",
            import.meta.url,
          ),
        () =>
          new URL(
            /* webpackIgnore: false */ /* turbopackIgnore: true */ "../../src/text-file.txt",
            import.meta.url,
          ),
      ]) {
        let protocol = "unresolved";
        try {
          protocol = create().protocol;
        } catch {}
        protocols.push(protocol);
      }
      return new Response(protocols.join(" "));
    },
  ],
  [
    // Comments Turbopack doesn't read as an opt-out, so it bundles these,
    // though webpack, which reads every comment in the expression, would leave
    // the first two as written.
    "not-ignored",
    async () => {
      const afterFirst = new URL(
        "../../src/text-file.txt",
        /* webpackIgnore: true */ import.meta.url,
      );
      const severalOptions = new URL(
        /* webpackIgnore: true, webpackPrefetch: true */ "../../src/text-file.txt",
        import.meta.url,
      );
      const overridden = new URL(
        /* webpackIgnore: true */ /* webpackIgnore: false */ "../../src/text-file.txt",
        import.meta.url,
      );
      return new Response(
        [afterFirst, severalOptions, overridden].map((url) => url.protocol).join(" "),
      );
    },
  ],
]);

export default async function handler(req: NextRequestLike): Promise<Response> {
  const run = handlers.get(req.nextUrl.searchParams.get("handler") ?? "");
  if (!run) return new Response("Invalid handler", { status: 400 });
  return run();
}
