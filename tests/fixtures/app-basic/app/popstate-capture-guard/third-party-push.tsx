"use client";
import { useEffect } from "react";

// Ported from Next.js's back-before-hydration fixture: an app's own history
// write landing between a missed traversal and the router's replay, from an
// effect that runs before BrowserRoot's. With "copy", the write reuses the
// current entry's state instead of custom data.
export function ThirdPartyPush() {
  useEffect(() => {
    const mode = (window as unknown as { __injectThirdPartyPush?: boolean | "copy" })
      .__injectThirdPartyPush;
    if (mode) {
      const data = mode === "copy" ? window.history.state : { thirdParty: true };
      window.history.pushState(data, "", `${window.location.pathname}?tp=1`);
    }
  }, []);
  return null;
}
