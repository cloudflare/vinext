import { forbidden, notFound } from "next/navigation";

export default async function LayoutAccessPanel({
  searchParams,
}: {
  searchParams: Promise<{ signal?: string }>;
}) {
  const { signal } = await searchParams;
  if (signal === "missing") notFound();
  if (signal === "denied") forbidden();
  return <p id="layout-access-panel">layout-access panel</p>;
}
