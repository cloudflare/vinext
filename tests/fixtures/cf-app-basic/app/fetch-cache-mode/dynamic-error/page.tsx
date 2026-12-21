import { FetchProbe } from "../probe";

// `dynamic = "error"` defaults the segment's fetchCache to "only-cache".
export const dynamic = "error";

export default function FetchCacheModeDynamicErrorPage() {
  return <FetchProbe path="dynamic-error" />;
}
