import type { ReactNode } from "react";

// Only a named slot: no page, default or ordinary folder declares `children`,
// so with experimental.explicitParallelRouteChildren this layout has none.
export default function NamedSlotMetadataLayout({ slot }: { slot: ReactNode }) {
  return <div data-testid="named-slot-metadata-layout">{slot}</div>;
}
