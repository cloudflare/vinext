import { NestedSlotUseParams } from "./use-params";

export default async function NestedSlotParamsInnerPage({
  params,
}: {
  params: Promise<{ slug: string[] }>;
}) {
  const { slug } = await params;
  return (
    <div>
      <p id="nested-slot-params-prop">prop slug: {slug.join("/")}</p>
      <NestedSlotUseParams />
    </div>
  );
}
