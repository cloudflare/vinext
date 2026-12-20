"use client";

// A layout-only route renders this default as its children: Next.js checks
// only its value, and skips Client Components when it does.
export const prefetch = "auto";

export default function Default() {
  return <p>Layout-only client default</p>;
}
