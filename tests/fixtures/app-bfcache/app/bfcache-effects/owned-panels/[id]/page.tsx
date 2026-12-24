import { EffectProbe } from "../../effect-probe";

export default async function OwnedPanelMain({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <>
      <h2>Owned panels {id}</h2>
      <EffectProbe name={`owned-main:${id}`} />
    </>
  );
}

export function generateStaticParams() {
  return ["a", "b"].map((id) => ({ id }));
}
