"use client";

// The module evaluates asynchronously, so its load outlasts the payload.
await new Promise((resolve) => setTimeout(resolve, 100));

export function Ready() {
  return <div id="async-module">async module</div>;
}
