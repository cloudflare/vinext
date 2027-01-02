"use client";

export default function Lazy({ label }: { label: string }) {
  return <div id="lazy">lazy content: {label}</div>;
}
