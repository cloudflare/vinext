import { FetchProbe } from "../probe";

export const fetchCache = "force-cache";

export default function FetchCacheModeForceCachePage() {
  return <FetchProbe path="force-cache" />;
}
