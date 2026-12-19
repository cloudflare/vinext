import { ThirdPartyPush } from "./third-party-push";
import { Watch } from "./watch";

// Issue #5244: an app-wide capturing popstate guard, mounted in a layout that
// stays mounted across the traversal.
export default function PopstateCaptureGuardLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Watch />
      <ThirdPartyPush />
      {children}
    </>
  );
}
