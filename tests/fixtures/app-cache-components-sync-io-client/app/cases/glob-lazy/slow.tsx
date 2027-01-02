"use client";

// The module evaluates asynchronously, so its load outlasts the payload.
await new Promise((resolve) => setTimeout(resolve, 100));

export default function GlobSlow() {
  return <div id="glob-slow">glob slow content</div>;
}
