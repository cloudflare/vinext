"use client";

import { preconnect } from "react-dom";

// Five preconnects of 43 characters each in React's Link header: the first
// four fit the fixture's reactMaxHeadersLength, the fifth only stays in the
// document.
export const HINT_ORIGINS = [1, 2, 3, 4, 5].map((n) => `https://hint-${n}.example.com`);

export function Hints() {
  for (const origin of HINT_ORIGINS) preconnect(origin);
  return <p data-testid="hints">hints</p>;
}
