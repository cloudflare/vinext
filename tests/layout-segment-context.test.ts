import { describe, expect, it } from "vite-plus/test";
import {
  keepRetainedSlotSegments,
  mergeLayoutSegmentMap,
} from "../packages/vinext/src/shims/layout-segment-context.js";

describe("layout segment context", () => {
  it("preserves omitted named-slot segments while replacing explicit keys", () => {
    const previous = {
      children: [],
      auth: ["login"],
      nav: ["login"],
    };

    expect(
      mergeLayoutSegmentMap(previous, {
        children: [],
        auth: ["reset"],
      }),
    ).toEqual({
      children: [],
      auth: ["reset"],
      nav: ["login"],
    });
  });

  it("keeps a retained slot element's previous segments", () => {
    const page = { type: "page" };
    expect(
      keepRetainedSlotSegments(
        { children: ["__DEFAULT__"] },
        { children: page },
        { children: [] },
        { children: page },
      ),
    ).toEqual({ children: [] });
  });

  it("uses the new segments when the slot element changed", () => {
    expect(
      keepRetainedSlotSegments(
        { children: ["next"] },
        { children: { type: "next" } },
        { children: ["previous"] },
        { children: { type: "previous" } },
      ),
    ).toEqual({ children: ["next"] });
  });

  // Two slot-only routes without a children page or default both store null
  // for the children element, so matching nulls must not keep the previous
  // route's segments.
  it("uses the new segments between two routes whose children render nothing", () => {
    expect(
      keepRetainedSlotSegments(
        { children: ["(__SLOT__)", "second"] },
        { children: null },
        { children: ["(__SLOT__)", "first"] },
        { children: null },
      ),
    ).toEqual({ children: ["(__SLOT__)", "second"] });
  });
});
