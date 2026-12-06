import { EffectProbe } from "../../../effect-probe";
import { ThrowButton } from "../../../throw-button";

export default async function OwnedPanelSlot({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <>
      <EffectProbe name={`owned-panel:${id}`} />
      <ThrowButton name={`owned-panel:${id}`} />
    </>
  );
}

export function generateStaticParams() {
  return ["a", "b"].map((id) => ({ id }));
}
