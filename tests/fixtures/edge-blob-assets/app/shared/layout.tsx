import type { ReactNode } from "react";

// A layout of an edge page and a Node.js sibling page. Next.js compiles it in
// each page's compilation; the Node.js page's keeps the URL a `file:` URL.
export default function SharedLayout({ children }: { children: ReactNode }) {
  let protocol = "unresolved";
  try {
    protocol = new URL("../../src/text-file.txt", import.meta.url).protocol;
  } catch {}
  return (
    <div id="shared-layout" data-protocol={protocol}>
      {children}
    </div>
  );
}
