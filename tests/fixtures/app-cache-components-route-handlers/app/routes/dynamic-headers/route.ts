import { headers } from "next/headers";
import { getSentinelValue } from "../../getSentinelValue";

export async function GET() {
  await headers();
  return new Response(JSON.stringify({ value: getSentinelValue(), type: "headers" }));
}
