import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  notFound();
}

export default function MetadataParentFileImageMissingPage() {
  return <main>Parent file image missing</main>;
}
