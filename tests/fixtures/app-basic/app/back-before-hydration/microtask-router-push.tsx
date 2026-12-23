"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

type MicrotaskRouterPushWindow = Window & { __injectMicrotaskRouterPush?: string };

// Simulates app code that navigates from a microtask its effect queued during
// hydration. That microtask is queued before the router's missed-traversal
// replay check runs, so the navigation it starts is newer than the replay and
// must win.
export function MicrotaskRouterPush() {
  const router = useRouter();
  useEffect(() => {
    const armedWindow = window as MicrotaskRouterPushWindow;
    const href = armedWindow.__injectMicrotaskRouterPush;
    // One shot: only the hydration pass navigates.
    delete armedWindow.__injectMicrotaskRouterPush;
    if (href) {
      queueMicrotask(() => router.push(href));
    }
  }, [router]);
  return null;
}
