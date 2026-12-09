/**
 * cloudflare/vinext#3166: Next.js 16.4.6 reports Web Vitals with web-vitals
 * v6 (packages/next/src/client/web-vitals.ts, vercel/next.js#97232): no FID,
 * and CLS, LCP, INP and FCP reported per soft navigation too.
 */
import { describe, expect, it, vi } from "vite-plus/test";

const subscriptions = vi.hoisted(() => [] as { name: string; opts: unknown }[]);

// `web-vitals` is a dependency of packages/vinext only: a bare specifier does
// not resolve from tests/, so the mock would never match the module the shim
// imports. Mock it by the path the shim resolves it from.
vi.mock("../packages/vinext/node_modules/web-vitals", () => {
  const subscribe = (name: string) => (callback: unknown, opts?: unknown) => {
    subscriptions.push({ name, opts });
    void callback;
  };
  return {
    onCLS: subscribe("CLS"),
    onFCP: subscribe("FCP"),
    onINP: subscribe("INP"),
    onLCP: subscribe("LCP"),
    onTTFB: subscribe("TTFB"),
  };
});

// Run the hook's effects as React would after a client mount.
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useEffect: (effect: () => void) => effect(),
    useRef: <T>(value: T) => ({ current: value }),
  };
});

describe("useReportWebVitals (web-vitals v6)", () => {
  it("subscribes like Next.js 16.4.6: soft navigations on, no FID", async () => {
    const { useReportWebVitals } = await import("../packages/vinext/src/shims/web-vitals.js");
    useReportWebVitals(() => {});

    expect(subscriptions).toEqual([
      { name: "CLS", opts: { reportSoftNavs: true } },
      { name: "LCP", opts: { reportSoftNavs: true } },
      { name: "INP", opts: { reportSoftNavs: true } },
      { name: "FCP", opts: { reportSoftNavs: true } },
      { name: "TTFB", opts: undefined },
    ]);
  });
});
