// A dotted path the trailing-slash redirect leaves alone, like /.well-known/*:
// both slash spellings reach the handler.
import { getSentinelValue } from "../../getSentinelValue";

export function GET() {
  return new Response(JSON.stringify({ value: getSentinelValue() }));
}
