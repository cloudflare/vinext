"use client";

import { useLayoutEffect } from "react";

// Writes a shallow entry from a layout effect of the first render, before the
// router's own hydration effects run.
export function ShallowWrite() {
  useLayoutEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("value") === "new") return;
    url.searchParams.set("value", "new");
    window.history.pushState(null, "", url.pathname + url.search);
  }, []);
  return null;
}
