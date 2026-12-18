"use client";

import useMedia from "fake-use-media";

export function SidebarProvider() {
  const isMobile = useMedia({ maxWidth: 767 });

  return <div id="client">{isMobile ? "mobile" : "desktop"}</div>;
}
