// Regression fixture ported from the Next.js deploy-suite test:
// .nextjs-ref/test/e2e/app-dir/pages-prefetch-as-app-route/pages-prefetch-as-app-route.test.ts
//
// "Route as modal": a Pages Router Link whose `href` stays on this page while
// its `as` is the App Router route /about. Next.js 16.4 keys the prefetch
// marker by the `as` path, so this page stays unmarked and its shallow links
// stay client-side. Used by E2E: app-router-prod/pages-prefetch-as-app-route.spec.ts
import Link from "next/link";
import { useRouter } from "next/router";

export default function PrefetchAsAppRoutePage() {
  const router = useRouter();
  return (
    <>
      <p id="pages-page">hello from pages/prefetch-as-app-route</p>
      <p id="tab">{router.query.tab || "a"}</p>
      <Link id="tab-b" href="/prefetch-as-app-route?tab=b" shallow>
        tab b
      </Link>
      <Link id="app-link" href="/prefetch-as-app-route?modal=1" as="/about" shallow>
        to app route
      </Link>
      {/*
        A Pages route that is the static prefix of the App route
        app/prefetch-flagged-prefix/[id], so the client router filter flags it.
      */}
      <Link id="flagged-link" href="/prefetch-flagged-prefix">
        to flagged pages route
      </Link>
      <button
        id="push-pretty"
        onClick={() => void router.push("/prefetch-flagged-prefix", "/prefetch-flagged-pretty")}
      >
        push the flagged route as a pretty URL
      </button>
      <button id="push-pretty-rewrite" onClick={() => void router.push("/prefetch-flagged-pretty")}>
        push the rewrite onto the flagged route
      </button>
    </>
  );
}
