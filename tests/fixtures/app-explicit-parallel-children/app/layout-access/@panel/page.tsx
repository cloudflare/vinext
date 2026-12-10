import { forbidden, notFound, redirect } from "next/navigation";

import { ClientSignal } from "./client-signal";

type Props = { searchParams: Promise<{ signal?: string }> };

export async function generateMetadata({ searchParams }: Props) {
  const { signal } = await searchParams;
  if (signal === "metadata-missing") notFound();
  if (signal === "metadata-redirect") redirect("/layout-only");
  return { title: "layout-access" };
}

export default async function LayoutAccessPanel({ searchParams }: Props) {
  const { signal } = await searchParams;
  if (signal === "missing") notFound();
  if (signal === "denied") forbidden();
  return (
    <>
      <ClientSignal signal={signal ?? ""} />
      <p id="layout-access-panel">layout-access panel</p>
    </>
  );
}
