import { fileURLToPath } from "node:url";

/**
 * `hostDir` holds the app's `http-stage-request.ts` and `http-stage-response.ts`
 * host entries. multi-stage-http-edge reuses this adapter with its own entries.
 */
export function httpStageCacheAdapter(hostDir: URL = new URL("./", import.meta.url)) {
  const requestEntry = fileURLToPath(new URL("./http-stage-request.ts", hostDir));
  const responseEntry = fileURLToPath(new URL("./http-stage-response.ts", hostDir));
  return {
    adapter: fileURLToPath(new URL("./http-stage-cache.runtime.ts", import.meta.url)),
    output: {
      entries: { request: requestEntry, response: responseEntry },
      entry: requestEntry,
      matchesBuild({ plugins }: { plugins: readonly { name?: string }[] }) {
        return plugins.some(({ name }) => name === "independent-http-stage-host");
      },
      type: "multi-stage" as const,
    },
  };
}
