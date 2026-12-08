// Used by E2E: app-router-prod/pages-prefetch-as-app-route.spec.ts. Its static
// prefix is the Pages route pages/prefetch-flagged-prefix.tsx, so Next.js's
// client router filter flags that Pages route too.
export default function PrefetchFlaggedPrefixAppPage() {
  return <p id="app-flagged-page">hello from app/prefetch-flagged-prefix/[id]</p>;
}
