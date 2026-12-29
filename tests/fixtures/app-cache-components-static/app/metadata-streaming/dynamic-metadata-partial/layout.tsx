// Ported from Next.js: test/e2e/app-dir/metadata-streaming-cache-components/app/dynamic-metadata/partial/layout.tsx
import { Suspense } from "react";

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <div>
      <h2>Suspenseful Layout</h2>
      <Suspense>{children}</Suspense>
    </div>
  );
}
