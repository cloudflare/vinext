import { getSentinelValue } from "../../getSentinelValue";

export async function GET() {
  await Promise.resolve();
  return new Response(JSON.stringify({ value: getSentinelValue(), message: "microtask" }));
}
