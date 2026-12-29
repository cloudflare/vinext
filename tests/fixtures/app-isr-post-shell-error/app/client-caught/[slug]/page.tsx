import { Suspense } from "react";
import { notFound } from "next/navigation";
import { ClientNote } from "./client-note";

// An ISR page whose Suspense boundary catches a notFound() thrown after the
// shell, beside a client component that throws during SSR for a slug
// starting with "broken", which React recovers by rendering it on the client.
// An RSC miss without a document of its own to store renders the document
// only for its status.
export const revalidate = 1;

export function generateStaticParams() {
  return [];
}

async function MissingDetails() {
  await new Promise((resolve) => setTimeout(resolve, 50));
  notFound();
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <div>
      <Suspense fallback={<p data-testid="note-loading">loading</p>}>
        <ClientNote slug={slug} />
      </Suspense>
      <Suspense fallback={<p data-testid="details-loading">loading</p>}>
        <MissingDetails />
      </Suspense>
    </div>
  );
}
