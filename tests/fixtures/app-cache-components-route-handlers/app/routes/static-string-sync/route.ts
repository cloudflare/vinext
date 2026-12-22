import { getSentinelValue } from "../../getSentinelValue";

export function GET() {
  return new Response(JSON.stringify({ value: getSentinelValue(), message: "string response" }));
}
