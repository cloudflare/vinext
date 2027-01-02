"use client";

// The module evaluates asynchronously, so its load outlasts the payload.
await new Promise((resolve) => setTimeout(resolve, 100));

export default function BoundSlow() {
  return <div id="bound-slow">bound slow content</div>;
}
