"use client";

import useMedia from "fake-use-media";
import namedOnly from "fake-named-only";

export function SidebarProvider() {
  const isMobile = useMedia({ maxWidth: 767 });

  return (
    <>
      <div id="client">{isMobile ? "mobile" : "desktop"}</div>
      <div id="client-named-only">{namedOnly.namedValue}</div>
    </>
  );
}
