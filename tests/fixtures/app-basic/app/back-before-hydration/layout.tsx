import { HydrationHold } from "./hydration-hold";
import { MicrotaskRouterPush } from "./microtask-router-push";
import { ThirdPartyPush } from "./third-party-push";
import { ThirdPartyReplace } from "./third-party-replace";

// Ported from Next.js: test/e2e/app-dir/back-before-hydration/app/layout.tsx
export default function BackBeforeHydrationLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <ThirdPartyPush />
      <ThirdPartyReplace />
      <MicrotaskRouterPush />
      <HydrationHold />
      {children}
    </>
  );
}
