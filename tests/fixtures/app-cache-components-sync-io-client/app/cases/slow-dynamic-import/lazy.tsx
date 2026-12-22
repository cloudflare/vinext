"use client";

// The module evaluates asynchronously, so its load outlasts the payload.
await new Promise((resolve) => setTimeout(resolve, 100));

export default function SlowLazy() {
  return <div id="slow-lazy">slow lazy content</div>;
}
