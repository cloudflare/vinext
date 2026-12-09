"use client";

import Link, { type LinkProps } from "next/link";
import { useState, type ReactNode } from "react";

// Next.js's segment-cache fixture link (test/e2e/app-dir/segment-cache/
// dynamic-on-hover/components/link-accordion.tsx): the Link mounts only once
// its checkbox is ticked, so the spec decides when its viewport prefetch
// starts.
export function LinkAccordion({
  href,
  children,
  prefetch,
  unstable_dynamicOnHover,
}: {
  href: string;
  children: ReactNode;
  prefetch?: LinkProps["prefetch"];
  unstable_dynamicOnHover?: boolean;
}) {
  const [isVisible, setIsVisible] = useState(false);
  return (
    <>
      <input
        type="checkbox"
        checked={isVisible}
        onChange={() => setIsVisible(!isVisible)}
        data-link-accordion={href}
      />
      {isVisible ? (
        <Link href={href} prefetch={prefetch} unstable_dynamicOnHover={unstable_dynamicOnHover}>
          {children}
        </Link>
      ) : (
        <>{children} (link is hidden)</>
      )}
    </>
  );
}
