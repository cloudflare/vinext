"use client";
import { useEffect } from "react";

// The worker imports "server-only", which must fail the build as it does for
// Next.js's browser graph.
export default function Page() {
  useEffect(() => {
    void navigator.serviceWorker.register(new URL("../lib/sw", import.meta.url));
  }, []);
  return <p>server-only service worker</p>;
}
