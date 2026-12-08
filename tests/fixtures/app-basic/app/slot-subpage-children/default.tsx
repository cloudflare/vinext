// /slot-subpage-children/drawer only matches @drawer. Strict route matching
// (on by default in Next.js 16.4.6) needs every sibling slot, `children`
// included, to have a page or default there
// (server/lib/router-utils/normalize-catchall-routes.ts:156-215). This explicit
// fallback completes the URL on a direct request, while a soft navigation still
// keeps the active children page. Ported from Next.js:
// test/e2e/app-dir/parallel-routes-revalidation/app/nested-revalidate/default.tsx
export default function SlotSubpageChildrenDefault() {
  return null;
}
