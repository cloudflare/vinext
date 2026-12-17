import { FetchProbe } from "../probe";

// No segment config: the control case, which reaches the upstream server.
export default function FetchCacheModeAutoPage() {
  return <FetchProbe path="auto" />;
}
