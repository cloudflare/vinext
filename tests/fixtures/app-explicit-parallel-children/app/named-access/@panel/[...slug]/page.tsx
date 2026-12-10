import { forbidden, notFound } from "next/navigation";

type Props = { params: Promise<{ slug: string[] }> };

export async function generateMetadata({ params }: Props) {
  const [signal] = (await params).slug;
  if (signal === "metadata-missing") notFound();
  return { title: "named-access" };
}

export default async function Panel({ params }: Props) {
  const [signal] = (await params).slug;
  if (signal === "missing") notFound();
  if (signal === "denied") forbidden();
  return <p id="panel">panel</p>;
}
