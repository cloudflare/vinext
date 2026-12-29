import { Suspense } from "react";

// A sidebar the shell doesn't wait for. For a slug ending in "broken" it fails,
// as an upstream fetch that rejects would. No error.tsx catches it.
async function Sidebar({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (slug.endsWith("broken")) {
    throw new Error(`sidebar upstream failed for ${slug}`);
  }
  return <aside data-testid="sidebar">sidebar</aside>;
}

export default function Layout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ slug: string }>;
}) {
  return (
    <div>
      {children}
      <Suspense fallback={<p data-testid="sidebar-loading">loading</p>}>
        <Sidebar params={params} />
      </Suspense>
    </div>
  );
}
