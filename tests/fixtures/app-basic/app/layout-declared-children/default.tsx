import { notFound } from "next/navigation";

// /layout-declared-children only matches @panel's own page. Strict route
// matching (on by default in Next.js 16.4.6) needs `children`, which
// `other/page.tsx` declares, to have a page or default there
// (server/lib/router-utils/normalize-catchall-routes.ts:156-215). This default
// does what Next.js's built-in parallel route default does
// (client/components/builtin/default.tsx), so a hard load is still a 404, and a
// soft navigation still keeps the active children page.
export default function LayoutDeclaredChildrenDefault() {
  notFound();
}
