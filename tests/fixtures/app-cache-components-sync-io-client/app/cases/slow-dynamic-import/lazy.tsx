"use client";

import dynamic from "next/dynamic";

// The module evaluates asynchronously, so its load outlasts the payload.
await new Promise((resolve) => setTimeout(resolve, 100));

const SlowInner = dynamic(() => import("./inner"));

export default function SlowLazy() {
  return (
    <>
      <div id="slow-lazy">slow lazy content</div>
      <SlowInner />
    </>
  );
}
