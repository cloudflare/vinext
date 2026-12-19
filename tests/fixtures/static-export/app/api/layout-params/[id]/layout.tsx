// A layout beside a Route Handler, at the same pattern. Next.js attaches no
// layouts to an App Route, so its generateStaticParams never runs for the
// handler, and its empty result doesn't fail the export.
export function generateStaticParams() {
  return [];
}

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
