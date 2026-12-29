// `lib/alias-values.mdx` imports 'some-lib', aliased to `false` in
// next.config.mjs, by name and by default.
import { values } from "../../../lib/alias-values.mdx";

export function GET() {
  return Response.json(values);
}
