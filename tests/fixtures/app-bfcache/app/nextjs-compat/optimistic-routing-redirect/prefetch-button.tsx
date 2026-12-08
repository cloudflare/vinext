"use client";

import { useRouter } from "next/navigation";

type Router = ReturnType<typeof useRouter>;
type PrefetchOptions = Parameters<Router["prefetch"]>[1];

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/optimistic-routing-redirect-prefetch-loop-regression/components/prefetch-button.tsx
export function PrefetchButton({ href }: { href: string }) {
  const router = useRouter();
  return (
    <button
      data-prefetch-full={href}
      onClick={() =>
        router.prefetch(href, {
          kind: "full" as NonNullable<PrefetchOptions>["kind"],
        })
      }
    >
      router.prefetch({href}, {'{ kind: "full" }'})
    </button>
  );
}
