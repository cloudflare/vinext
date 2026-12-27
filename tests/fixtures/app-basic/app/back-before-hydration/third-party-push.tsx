"use client";

import { useEffect } from "react";

// Simulates a third-party script writing to history between the router's
// traversal detection and its popstate replay: this component's effect runs
// after the initial history write was skipped but before the root's effects.
export function ThirdPartyPush() {
  useEffect(() => {
    if ((window as Window & { __injectThirdPartyPush?: boolean }).__injectThirdPartyPush) {
      window.history.pushState({ thirdParty: true }, "", window.location.pathname + "?tp=1");
    }
  }, []);
  return null;
}
