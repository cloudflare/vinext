import { createContext } from "react";

/**
 * Whether the segment rendering below is the one shown, false inside a
 * retained (hidden) Activity entry or below one. Next.js passes the same
 * signal to each segment's RedirectBoundary as `isActive && stateKey ===
 * activeStateKey` (packages/next/src/client/components/layout-router.tsx).
 * Outside any retained entry, the segment is shown.
 */
export const SegmentActivityContext = createContext(true);
