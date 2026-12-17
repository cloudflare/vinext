import { FetchProbe } from "../probe";

// No segment config, but the fetch asks for force-cache itself.
export default function FetchCacheModeExplicitForceCachePage() {
  return <FetchProbe path="explicit-force-cache" init={{ cache: "force-cache" }} />;
}
