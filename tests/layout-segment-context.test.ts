import { describe, expect, it } from "vite-plus/test";
import {
  keepRetainedSlotSegments,
  mergeLayoutSegmentMap,
} from "../packages/vinext/src/shims/layout-segment-context.js";
import {
  getElementsRecordToken,
  getRetainedElementSource,
  isRetainedElement,
  mergeElements,
} from "../packages/vinext/src/shims/slot.js";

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

  it("keeps the segments a retained slot rendered with", () => {
    expect(
      keepRetainedSlotSegments({ children: ["__DEFAULT__"] }, { children: { children: [] } }),
    ).toEqual({ children: [] });
  });

  it("uses the new segments for a slot the router didn't retain", () => {
    expect(keepRetainedSlotSegments({ children: ["next"] }, {})).toEqual({ children: ["next"] });
  });
});

describe("retained elements", () => {
  const pageId = "slot:children:/";

  // A server page's value can be a primitive, so two pages that return the
  // same string have equal values. Only the merge's own record of what it kept
  // shows which one the router retained.
  it("counts an element as retained only when the merge kept it", () => {
    const replaced = mergeElements({ [pageId]: "same" }, { [pageId]: "same" });
    expect(isRetainedElement(replaced, pageId)).toBe(false);

    const kept = mergeElements(
      { [pageId]: "same" },
      {},
      { preserveAbsentSlots: false, preservePreviousSlotIds: [pageId] },
    );
    expect(kept[pageId]).toBe("same");
    expect(isRetainedElement(kept, pageId)).toBe(true);
  });

  // A restored history snapshot is merged again as the next record, with its
  // retained page already in it.
  it("keeps the retention of a record merged again", () => {
    const kept = mergeElements(
      { [pageId]: "same" },
      {},
      { preserveAbsentSlots: false, preservePreviousSlotIds: [pageId] },
    );
    const restored = mergeElements({ [pageId]: "other" }, kept, { clearAbsentSlots: true });
    expect(isRetainedElement(restored, pageId)).toBe(true);

    const replaced = mergeElements(kept, { [pageId]: "same" }, { clearAbsentSlots: true });
    expect(isRetainedElement(replaced, pageId)).toBe(false);
  });

  // A -> B keeps A's page -> C replaces it -> back to B. B's restored record
  // still points at A, whose segments the page rendered with, not C's.
  it("traces a retained element to the record that first rendered it", () => {
    const first = { [pageId]: "first" };
    const kept = mergeElements(
      first,
      {},
      {
        preserveAbsentSlots: false,
        preservePreviousSlotIds: [pageId],
      },
    );
    const keptAgain = mergeElements(
      kept,
      {},
      {
        preserveAbsentSlots: false,
        preservePreviousSlotIds: [pageId],
      },
    );
    expect(getRetainedElementSource(keptAgain, pageId)).toBe(getElementsRecordToken(first));

    const replacing = mergeElements(keptAgain, { [pageId]: "other" });
    expect(getRetainedElementSource(replacing, pageId)).toBe(null);
    const restored = mergeElements(replacing, kept, { clearAbsentSlots: true });
    expect(getRetainedElementSource(restored, pageId)).toBe(getElementsRecordToken(first));
  });

  it("retains nothing in a record no merge produced", () => {
    expect(isRetainedElement({ [pageId]: "same" }, pageId)).toBe(false);
  });
});
