import { describe, expect, it } from "vite-plus/test";
import { isParallelSlotOwnedCommit } from "../packages/vinext/src/server/app-browser-visible-commit.js";

// Ported from Next.js: test/e2e/app-dir/parallel-routes-and-interception
// ("should only scroll to the parallel route that was navigated to"). A soft
// navigation to a URL whose `children` has only a `default` keeps the page and
// changes only @modal. Next.js's scroll handler acts on the changed segments,
// so the retained page must not scroll the document.

type Commit = Parameters<typeof isParallelSlotOwnedCommit>[0];

function commit(preservePreviousSlotIds: string[], interception: Commit["interception"] = null) {
  return {
    decision: { preservePreviousSlotIds },
    interception,
  } as unknown as Commit;
}

describe("isParallelSlotOwnedCommit", () => {
  it("hands the scroll to the slots when the commit keeps the previous children", () => {
    expect(isParallelSlotOwnedCommit(commit(["slot:children:/parallel-scroll"]))).toBe(true);
  });

  it("leaves the scroll with the page when only named slots are kept", () => {
    expect(isParallelSlotOwnedCommit(commit(["slot:modal:/parallel-scroll"]))).toBe(false);
    expect(isParallelSlotOwnedCommit(commit([]))).toBe(false);
  });

  it("hands the scroll to the slots on an intercepted route", () => {
    const interception: Commit["interception"] = {
      slotId: "slot:modal:/",
      sourceMatchedUrl: "/",
      sourceRouteId: "route:/",
      targetMatchedUrl: "/photo/1",
      targetRouteId: "route:/photo/[id]",
    };
    expect(isParallelSlotOwnedCommit(commit([], interception))).toBe(true);
  });
});
