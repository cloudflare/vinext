"use client";

// Loaded only once the outer lazy module has rendered.
await new Promise((resolve) => setTimeout(resolve, 100));

export default function SlowInner() {
  return <div id="slow-inner">slow inner content</div>;
}
