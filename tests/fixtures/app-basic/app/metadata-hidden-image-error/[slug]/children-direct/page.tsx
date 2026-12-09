export const dynamic = "force-dynamic";

// The page beside a page-less `@children` folder is the segment's `children`
// branch, so that folder's opengraph-image isn't resolved before this runs.
export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (slug === "slot-boom") throw new Error("children-direct page generateMetadata boom");
  return { title: "hidden-image-error-children-direct" };
}

export default function Page() {
  return <p>hidden image error children direct</p>;
}
