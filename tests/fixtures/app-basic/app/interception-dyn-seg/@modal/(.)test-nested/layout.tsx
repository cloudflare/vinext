"use client";

import { useSelectedLayoutSegments } from "next/navigation";

// As in Next.js's fixture (test/e2e/app-dir/interception-dynamic-segment/app/
// @modal/(.)test-nested/layout.tsx): the intercepting route renders its
// @sidebar slot, a slot nested inside the @modal slot, and has no ordinary
// children route. It also shows the segments below it, which Next.js's
// layout-router gives each layout.
export default function Layout(props: { children?: React.ReactNode; sidebar: React.ReactNode }) {
  const sidebarSegments = useSelectedLayoutSegments("sidebar");
  const childrenSegments = useSelectedLayoutSegments();
  const unexpectedChildren =
    "children" in props ? <div id="unexpected-children-slot">{props.children}</div> : null;

  return (
    <div>
      <div id="nested-layout-segments">
        sidebar: {sidebarSegments.join("|")}; children: {childrenSegments.join("|")}
      </div>
      {unexpectedChildren}
      <div id="nested-sidebar-slot">{props.sidebar}</div>
    </div>
  );
}
