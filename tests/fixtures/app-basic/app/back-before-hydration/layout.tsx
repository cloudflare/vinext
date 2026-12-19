import { MicrotaskRouterPush } from "./microtask-router-push";
import { ThirdPartyPush } from "./third-party-push";

// Ported from Next.js: test/e2e/app-dir/back-before-hydration/app/layout.tsx
export default function BackBeforeHydrationLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <ThirdPartyPush />
      <MicrotaskRouterPush />
      {children}
    </>
  );
}
