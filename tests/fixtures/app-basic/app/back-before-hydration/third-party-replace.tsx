"use client";

import { useEffect } from "react";

// Like ThirdPartyPush, with replaceState: a third-party script rewrites the
// current entry between the router's traversal detection and its replay.
export function ThirdPartyReplace() {
  useEffect(() => {
    const armedWindow = window as Window & { __injectThirdPartyReplace?: boolean };
    if (armedWindow.__injectThirdPartyReplace) {
      // One shot: only the hydration pass writes.
      delete armedWindow.__injectThirdPartyReplace;
      window.history.replaceState({ thirdParty: true }, "", window.location.pathname + "?tr=1");
    }
  }, []);
  return null;
}
