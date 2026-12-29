// Only ./marker/route.ts imports this. The cached function in ./cached.ts reads
// the value it sets, so an edit here changes that function's output without
// re-evaluating anything the page imports.
export const marker = "initial";
(globalThis as { __vinextPrivateDevMarker?: string }).__vinextPrivateDevMarker = marker;
