import type { ReactNode } from "react";

// A route group layout above the slot's root page: the group is its own
// segment in the route tree, though the slot's URL segments leave it out.
export const prefetch = "force-disabled";

export default function GroupLayout({ children }: { children: ReactNode }) {
  return <div>{children}</div>;
}
