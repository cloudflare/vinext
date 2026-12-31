import { describe, expect, it } from "vite-plus/test";
import {
  canonicalizeAppPageParams,
  resolveAppPagePatternStateKey,
  resolveAppPageRouteStateKey,
  resolveAppPageLoadingStateKey,
  resolveAppPageSegmentStateKey,
  resolveAppPageTemplateStateKey,
} from "../packages/vinext/src/server/app-page-segment-state.js";

describe("app page segment state keys", () => {
  // Mirrors Next.js createRouterCacheKey(..., true): the React state key is
  // the active segment identity without search params, so search-only changes
  // do not reset templates or boundaries.
  it("resolves dynamic params into segment state keys without search params", () => {
    expect(
      resolveAppPageSegmentStateKey(["dashboard", "[team]", "settings"], 1, {
        team: "alpha",
      }),
    ).toBe("team|alpha|d");
  });

  it("skips route groups when selecting the state key below a tree position", () => {
    expect(
      resolveAppPageSegmentStateKey(["(marketing)", "blog", "[slug]"], 0, {
        slug: "launch",
      }),
    ).toBe("blog");
    expect(
      resolveAppPageSegmentStateKey(["(marketing)", "blog", "[slug]"], 1, {
        slug: "launch",
      }),
    ).toBe("blog");
    expect(
      resolveAppPageSegmentStateKey(["(marketing)", "blog", "[slug]"], 2, {
        slug: "launch",
      }),
    ).toBe("slug|launch|d");
  });

  // Next.js keys a loading boundary by createSegmentKey(activeSegment) of the
  // segment directly below the loading.tsx, and route groups are segments of
  // their own there (layout-router.tsx).
  it("keys a loading boundary by the segment directly below it, route groups included", () => {
    const segments = ["(marketing)", "blog", "[slug]"];
    expect(resolveAppPageLoadingStateKey(segments, 0, { slug: "launch" })).toBe("(marketing)");
    expect(resolveAppPageLoadingStateKey(segments, 1, { slug: "launch" })).toBe("blog");
    expect(resolveAppPageLoadingStateKey(segments, 2, { slug: "launch" })).toBe("slug|launch|d");
    expect(resolveAppPageLoadingStateKey(segments, 3, { slug: "launch" })).toBe("");
  });

  it("uses the full visible segment-state path for route-wide reset keys", () => {
    expect(
      resolveAppPageRouteStateKey(["(marketing)", "blog", "[slug]"], {
        slug: "launch",
      }),
    ).toBe(JSON.stringify(["blog", "slug|launch|d"]));

    expect(
      resolveAppPageRouteStateKey(["posts", "[id]"], {
        id: "123",
      }),
    ).not.toBe(
      resolveAppPageRouteStateKey(["photos", "[id]"], {
        id: "123",
      }),
    );

    expect(resolveAppPageRouteStateKey(["account", "settings"], {})).not.toBe(
      resolveAppPageRouteStateKey(["admin", "settings"], {}),
    );
  });

  it("keeps catch-all segment keys canonical", () => {
    expect(
      resolveAppPageSegmentStateKey(["docs", "[...parts]"], 1, {
        parts: ["guides", "routing"],
      }),
    ).toBe("parts|guides/routing|c");
    expect(
      resolveAppPageSegmentStateKey(["docs", "[[...parts]]"], 1, {
        parts: [],
      }),
    ).toBe("parts||oc");

    const first = { parts: ["a/b", "c"] };
    const second = { parts: ["a", "b/c"] };
    canonicalizeAppPageParams(first);
    canonicalizeAppPageParams(second);
    expect(first).toEqual({ parts: ["a%2Fb", "c"] });
    expect(second).toEqual({ parts: ["a", "b%2Fc"] });
    expect(resolveAppPageRouteStateKey(["docs", "[...parts]"], first)).not.toBe(
      resolveAppPageRouteStateKey(["docs", "[...parts]"], second),
    );
  });

  it("canonicalizes interception pattern params with their full target path", () => {
    expect(
      resolveAppPagePatternStateKey([":lang", "photo", ":id"], {
        lang: "en",
        id: "42",
      }),
    ).toBe(JSON.stringify(["lang|en|d", "photo", "id|42|d"]));
    expect(
      resolveAppPagePatternStateKey(["docs", ":parts+"], {
        parts: ["guides", "routing"],
      }),
    ).toBe(JSON.stringify(["docs", "parts|guides/routing|c"]));
    expect(resolveAppPagePatternStateKey(["docs", ":parts*"], {})).toBe(
      JSON.stringify(["docs", "parts||oc"]),
    );
  });

  it("uses the owning dynamic segment for leaf templates", () => {
    expect(resolveAppPageTemplateStateKey(["docs", "[slug]"], 1, { slug: "launch" })).toBe(
      JSON.stringify(["docs", "slug|launch|d"]),
    );
    expect(resolveAppPageTemplateStateKey(["docs", "[slug]"], 2, { slug: "launch" })).toBe(
      JSON.stringify(["docs", "slug|launch|d"]),
    );
  });

  it("includes dynamic ancestors in non-leaf template state", () => {
    expect(resolveAppPageTemplateStateKey(["[tenant]", "settings"], 1, { tenant: "a" })).toBe(
      JSON.stringify(["tenant|a|d", "settings"]),
    );
    expect(resolveAppPageTemplateStateKey(["[tenant]", "settings"], 1, { tenant: "b" })).toBe(
      JSON.stringify(["tenant|b|d", "settings"]),
    );
    expect(
      resolveAppPageTemplateStateKey(["[tenant]", "(group)", "settings"], 1, {
        tenant: "a",
      }),
    ).toBe(JSON.stringify(["tenant|a|d", "(group)"]));
    expect(resolveAppPageTemplateStateKey(["(stable)", "[id]"], 0, { id: "a" })).toBe(
      JSON.stringify(["(stable)"]),
    );
  });
});
