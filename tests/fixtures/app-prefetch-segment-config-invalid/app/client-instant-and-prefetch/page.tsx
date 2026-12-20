"use client";

// Next.js checks `instant` before `prefetch`, so this reports `instant`.
export const instant = false;
export const prefetch = "auto";

export default function Page() {
  return <p>Client page with instant and prefetch</p>;
}
