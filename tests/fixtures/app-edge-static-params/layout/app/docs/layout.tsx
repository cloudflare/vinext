// Next.js reads the layouts above each page too: this layout's exports fail
// the build of /docs/[slug]/page (error E42).
export const runtime = "edge";

export function generateStaticParams() {
  return [{ slug: "intro" }];
}

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return <section>{children}</section>;
}
