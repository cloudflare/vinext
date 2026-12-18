// The cached function in ./cached.ts reads this without importing it, so an
// edit here doesn't re-evaluate the module that defines that function.
export const marker = "initial";
(globalThis as { __vinextPrivateDevMarker?: string }).__vinextPrivateDevMarker = marker;
