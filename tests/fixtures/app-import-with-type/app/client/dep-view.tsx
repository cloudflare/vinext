"use client";

// A dependency whose own imports carry a type attribute.
import { depSource, depText } from "text-attr-dep";

export function DepView() {
  return (
    <>
      <p id="dep-text">{depText}</p>
      <p id="dep-source">{depSource}</p>
    </>
  );
}
