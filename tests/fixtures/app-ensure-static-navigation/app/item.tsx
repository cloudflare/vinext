import { notFound } from "next/navigation";

const KNOWN_SLUGS = new Set(["prerendered", "not-prerendered"]);

async function lookUp(slug: string) {
  "use cache";
  await new Promise((resolve) => setTimeout(resolve, 50));
  return KNOWN_SLUGS.has(slug) ? slug : null;
}

export async function Item({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const item = await lookUp(slug);
  if (item === null) notFound();
  return <p id="slug">{`Slug: ${item}`}</p>;
}
