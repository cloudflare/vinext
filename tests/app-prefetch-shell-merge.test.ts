import React from "react";
import { describe, expect, it } from "vite-plus/test";
import { AppElementsWire, type AppElements } from "../packages/vinext/src/server/app-elements.js";
import {
  hashMountedLayoutIdentity,
  parseMountedLayoutsHeader,
} from "../packages/vinext/src/server/app-mounted-layouts.js";
import {
  createPrefetchShellLayoutsHeader,
  mergeDynamicPrefetchWithShell,
} from "../packages/vinext/src/server/app-prefetch-shell-merge.js";

// A <Link unstable_dynamicOnHover> prefetches the static shell, then on hover
// the dynamic data without the layouts the shell holds, and the navigation
// needs no request. Ported from Next.js:
// test/e2e/app-dir/segment-cache/dynamic-on-hover/dynamic-on-hover.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/segment-cache/dynamic-on-hover/dynamic-on-hover.test.ts

const ROOT_LAYOUT = AppElementsWire.encodeLayoutId("/");
const DYNAMIC_LAYOUT = AppElementsWire.encodeLayoutId("/dynamic");
const PAGE = AppElementsWire.encodePageId("/dynamic", null);
const ROUTE = AppElementsWire.encodeRouteId("/dynamic", null);

const identities = {
  [ROOT_LAYOUT]: "/",
  [DYNAMIC_LAYOUT]: "/dynamic",
  [PAGE]: "/dynamic",
};

function payload(
  elements: Record<string, unknown>,
  options: { identities?: Record<string, string>; skippedLayoutIds?: string[] } = {},
): AppElements {
  return AppElementsWire.decode({
    ...AppElementsWire.createMetadataEntries({
      bfcacheSegmentIdentities: options.identities ?? identities,
      interceptionContext: null,
      layoutIds: [ROOT_LAYOUT, DYNAMIC_LAYOUT],
      rootLayoutTreePath: "/",
      routeId: ROUTE,
    }),
    ...(options.skippedLayoutIds
      ? { [AppElementsWire.keys.skippedLayoutIds]: options.skippedLayoutIds }
      : {}),
    ...elements,
  } as never);
}

const shellRootLayout = React.createElement("html", null, "root");
const shellDynamicLayout = React.createElement("div", null, "Static content in layout of dynamic page");

function createShell(shellIdentities = identities): AppElements {
  return payload(
    {
      [ROOT_LAYOUT]: shellRootLayout,
      [DYNAMIC_LAYOUT]: shellDynamicLayout,
      [PAGE]: React.createElement("div", null, "Loading dynamic data..."),
    },
    { identities: shellIdentities },
  );
}

function createDynamic(): AppElements {
  return payload(
    { [PAGE]: React.createElement("div", { id: "dynamic-content" }, "Dynamic content") },
    { skippedLayoutIds: [ROOT_LAYOUT, DYNAMIC_LAYOUT] },
  );
}

describe("createPrefetchShellLayoutsHeader", () => {
  it("names every layout the shell holds, outermost first", () => {
    const header = createPrefetchShellLayoutsHeader(createShell());
    expect(header).toBe(
      [hashMountedLayoutIdentity("/"), hashMountedLayoutIdentity("/dynamic")].join(","),
    );
    expect(parseMountedLayoutsHeader(header)).toEqual(
      new Set([hashMountedLayoutIdentity("/"), hashMountedLayoutIdentity("/dynamic")]),
    );
  });

  it("stops at the first layout the shell doesn't hold", () => {
    const shell = createShell();
    const withoutRoot = { ...shell } as Record<string, unknown>;
    delete withoutRoot[ROOT_LAYOUT];
    expect(createPrefetchShellLayoutsHeader(withoutRoot as AppElements)).toBeNull();
  });
});

describe("mergeDynamicPrefetchWithShell", () => {
  it("fills the layouts the dynamic prefetch left out in from the shell", () => {
    const merged = mergeDynamicPrefetchWithShell(createShell(), createDynamic());
    expect(merged).not.toBeNull();
    expect(merged![ROOT_LAYOUT]).toBe(shellRootLayout);
    expect(merged![DYNAMIC_LAYOUT]).toBe(shellDynamicLayout);
    // The page is the dynamic one, not the shell's loading state.
    expect(merged![PAGE]).toEqual(
      React.createElement("div", { id: "dynamic-content" }, "Dynamic content"),
    );
    // Whole again, so a navigation commits it from any state.
    expect(AppElementsWire.readMetadata(merged!).skippedLayoutIds).toEqual([]);
  });

  it("takes a whole response as it is", () => {
    const whole = payload({
      [ROOT_LAYOUT]: React.createElement("html"),
      [DYNAMIC_LAYOUT]: React.createElement("div"),
      [PAGE]: React.createElement("div", null, "Dynamic content"),
    });
    expect(mergeDynamicPrefetchWithShell(createShell(), whole)).toBe(whole);
  });

  it("refuses a layout the shell rendered for another segment identity", () => {
    const staleShell = createShell({ ...identities, [DYNAMIC_LAYOUT]: "/other" });
    expect(mergeDynamicPrefetchWithShell(staleShell, createDynamic())).toBeNull();
  });

  it("refuses a left-out layout the shell doesn't hold", () => {
    const shell = { ...createShell() } as Record<string, unknown>;
    delete shell[DYNAMIC_LAYOUT];
    expect(mergeDynamicPrefetchWithShell(shell as AppElements, createDynamic())).toBeNull();
  });
});
