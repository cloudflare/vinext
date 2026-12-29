// Returns an already gzip-encoded body: the build must store its bytes as
// sent, not the decoded form a fetch client would read.
import { gzipSync } from "node:zlib";
import { getSentinelValue } from "../../getSentinelValue";

export function GET() {
  return new Response(gzipSync(JSON.stringify({ value: getSentinelValue() })), {
    headers: { "content-encoding": "gzip", "content-type": "application/json" },
  });
}
