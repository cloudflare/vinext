import { describe, expect, it } from "vite-plus/test";
import { applyPrefetchRequestKindHeaders } from "../packages/vinext/src/shims/app-router-navigation.js";

// Next.js's client marks each prefetch by its fetch strategy
// (client/components/segment-cache): a per-segment static request carries
// `Next-Router-Segment-Prefetch`, a runtime prefetch `Next-Router-Prefetch: 2`
// and an App Shell `3`, without the segment header. Next.js's router-act test
// helper classifies responses by these headers (test/lib/router-act.ts).

function headersFor(renderMode: string): Headers {
  return new Headers({
    "next-router-prefetch": "1",
    "next-router-segment-prefetch": "1",
    "x-vinext-rsc-render-mode": renderMode,
  });
}

describe("applyPrefetchRequestKindHeaders", () => {
  it.each([
    ["prefetch-app-shell", "3"],
    ["prefetch-partial", "2"],
    ["prefetch-partial-navigation", "2"],
  ])("sends a %s prefetch as a runtime request (%s)", (mode, value) => {
    const headers = headersFor(mode);
    applyPrefetchRequestKindHeaders(headers);
    expect(headers.get("next-router-prefetch")).toBe(value);
    expect(headers.has("next-router-segment-prefetch")).toBe(false);
  });

  it.each(["prefetch-static-shell", "prefetch-loading-shell", "prefetch-dynamic-shell"])(
    "keeps a %s prefetch a static one",
    (mode) => {
      const headers = headersFor(mode);
      applyPrefetchRequestKindHeaders(headers);
      expect(headers.get("next-router-prefetch")).toBe("1");
      expect(headers.get("next-router-segment-prefetch")).toBe("1");
    },
  );

  it("leaves a request that isn't a prefetch alone", () => {
    const headers = new Headers({ "x-vinext-rsc-render-mode": "prefetch-app-shell" });
    applyPrefetchRequestKindHeaders(headers);
    expect(headers.has("next-router-prefetch")).toBe(false);
  });
});
