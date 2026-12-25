// Ported from Next.js test/e2e/app-dir/cache-components/app/routes/[dyn]/route.ts
import { getSentinelValue } from "../../getSentinelValue";

export async function generateStaticParams() {
  return [{ dyn: "1" }];
}

export async function GET(_request: Request, props: { params: Promise<{ dyn: string }> }) {
  const { dyn } = await props.params;
  return new Response(
    JSON.stringify({ value: getSentinelValue(), type: "dynamic params", param: dyn }),
  );
}
