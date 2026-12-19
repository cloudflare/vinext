"use client";
import { useEffect } from "react";

// Ported from Next.js's back-before-hydration fixture: an app's own history
// write landing between a missed traversal and the router's replay, from an
// effect that runs before BrowserRoot's.
export function ThirdPartyPush() {
  useEffect(() => {
    if ((window as unknown as { __injectThirdPartyPush?: boolean }).__injectThirdPartyPush) {
      window.history.pushState({ thirdParty: true }, "", `${window.location.pathname}?tp=1`);
    }
  }, []);
  return null;
}
