export const dynamic = "force-dynamic";

// `@children` is this segment's `children` branch, so Next.js resolves the
// sibling opengraph-image before it calls this; when that file rejects, this
// never runs.
export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (slug === "slot-boom") throw new Error("children-branch page generateMetadata boom");
  return { title: "hidden-image-error-children-branch" };
}

export default function Page() {
  return <p>hidden image error children branch</p>;
}
