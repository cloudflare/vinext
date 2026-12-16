import Link from "next/link";
import { redirect } from "next/navigation";

type Props = { params: Promise<{ case: string }> };

export async function generateMetadata({ params }: Props) {
  const routeCase = (await params).case;
  if (routeCase === "metadata-error") throw new Error("metadata failed");
  if (routeCase === "metadata-redirect") redirect("/named-slot-metadata/success");
  return { title: `Named slot metadata: ${routeCase}` };
}

export default async function NamedSlotMetadataPage({ params }: Props) {
  const routeCase = (await params).case;
  return (
    <section>
      <p data-testid="named-slot-metadata-page">Named slot page: {routeCase}</p>
      <Link href="/named-slot-metadata/metadata-error" data-testid="to-metadata-error">
        metadata error
      </Link>
      <Link href="/named-slot-metadata/metadata-redirect" data-testid="to-metadata-redirect">
        metadata redirect
      </Link>
    </section>
  );
}
