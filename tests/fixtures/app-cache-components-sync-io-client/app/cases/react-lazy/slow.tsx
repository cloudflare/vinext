"use client";

// The module evaluates asynchronously, so its load outlasts the payload.
await new Promise((resolve) => setTimeout(resolve, 100));

export default function ReactLazySlow() {
  return <div id="react-lazy-slow">react lazy content</div>;
}
