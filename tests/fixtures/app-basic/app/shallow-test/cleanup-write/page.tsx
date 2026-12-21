"use client";

import Link from "next/link";
import { useLayoutEffect } from "react";

/**
 * Writes a shallow URL from a layout effect cleanup, which runs while the
 * navigation away from this page commits. The destination's URL is already
 * written by then, so the relative write lands on the destination's entry.
 */
export default function ShallowCleanupWritePage() {
  useLayoutEffect(
    () => () => {
      window.history.replaceState(null, "", "?q=cleanup");
    },
    [],
  );

  return (
    <Link href="/shallow-test/suspends-on-search-params" data-testid="cleanup-write-link">
      suspends on search params
    </Link>
  );
}
