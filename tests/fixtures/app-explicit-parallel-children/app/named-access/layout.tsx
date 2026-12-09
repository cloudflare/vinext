import type { ReactNode } from "react";

// Only a named slot, so its not-found and forbidden files have no `children`
// to wrap.
export default function NamedAccessLayout({ panel }: { panel: ReactNode }) {
  return <main>{panel}</main>;
}
