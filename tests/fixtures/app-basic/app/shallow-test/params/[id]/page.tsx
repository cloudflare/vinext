import { ParamsLog } from "./params-log";

async function SlowContent() {
  await new Promise((resolve) => setTimeout(resolve, 3000));
  return <p data-testid="params-slow-content">slow content</p>;
}

/**
 * `/shallow-test/params/slow` suspends its navigation render for 3s, with no
 * Suspense boundary of its own, so a test can write a shallow URL on the page
 * it navigates away from while that render is pending.
 */
export default async function ShallowParamsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <>
      <ParamsLog />
      {id === "slow" ? <SlowContent /> : null}
    </>
  );
}
