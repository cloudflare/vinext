"use client";
import { useEffect } from "react";

// Records whether the page being left is still mounted when a capturing
// popstate listener on window runs.
export function Watch() {
  useEffect(() => {
    const w = window as unknown as { __popstateCaptureSeen: boolean[] };
    w.__popstateCaptureSeen = [];
    const listener = () => {
      w.__popstateCaptureSeen.push(document.getElementById("popstate-capture-draft") !== null);
    };
    window.addEventListener("popstate", listener, { capture: true });
    return () => window.removeEventListener("popstate", listener, { capture: true });
  }, []);
  return null;
}
