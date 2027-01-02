"use client";

// A module that takes a while to load: its evaluation waits a few tasks.
await new Promise((resolve) => setTimeout(resolve, 50));

export default function Widget() {
  return <p id="client-plugin-lazy-content">client plugin lazy content</p>;
}
