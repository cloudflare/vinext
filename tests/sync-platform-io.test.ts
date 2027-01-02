import { describe, expect, it } from "vite-plus/test";
import {
  installSyncPlatformIOTracking,
  isPrerenderInterruptedError,
} from "../packages/vinext/src/server/sync-platform-io.js";

describe("sync platform I/O tracking", () => {
  it("only takes an Error with the interrupt digest for its interrupt, as Next.js does", () => {
    const interrupted = Object.assign(new Error("interrupted"), {
      digest: "NEXT_PRERENDER_INTERRUPTED",
    });
    expect(isPrerenderInterruptedError(interrupted)).toBe(true);
    expect(isPrerenderInterruptedError({ digest: "NEXT_PRERENDER_INTERRUPTED" })).toBe(false);
  });

  it("installs a Date.now that looks native: bound, with no prototype or source", () => {
    installSyncPlatformIOTracking();
    expect(Object.hasOwn(Date.now, "prototype")).toBe(false);
    expect(Function.prototype.toString.call(Date.now)).toContain("[native code]");
    expect(typeof Date.now()).toBe("number");
  });
});
