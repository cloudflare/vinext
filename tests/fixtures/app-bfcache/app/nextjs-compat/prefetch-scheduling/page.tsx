"use client";

import Link from "next/link";
import { useState } from "react";

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/prefetch-scheduling/app/cancellation/page.tsx
const root = "/nextjs-compat/prefetch-scheduling";

export default function PrefetchSchedulingPage() {
  const [areLinksVisible, setLinksVisibility] = useState(false);
  const [showMoreLinks, setShowMoreLinks] = useState(false);

  return (
    <>
      <label>
        <input
          type="checkbox"
          checked={areLinksVisible}
          onChange={() => setLinksVisibility(!areLinksVisible)}
        />
        {areLinksVisible ? "Hide" : "Show"} Links
      </label>
      <ul id="links-container" hidden={!areLinksVisible}>
        <Links start={1} end={7} />
        {showMoreLinks ? (
          <Links start={8} end={10} />
        ) : (
          <li>
            <button id="show-more-links" type="button" onClick={() => setShowMoreLinks(true)}>
              Show more links
            </button>
          </li>
        )}
      </ul>
    </>
  );
}

function Links({ start, end }: { start: number; end: number }) {
  const links: React.ReactNode[] = [];
  for (let pageNumber = start; pageNumber <= end; pageNumber++) {
    links.push(
      <li key={pageNumber}>
        <Link href={`${root}/${pageNumber}`}>Link to page {pageNumber}</Link>
      </li>,
    );
  }
  return links;
}
