import { notFound } from "next/navigation";

// /layout-declared only matches @panel's page. Strict route matching (on by
// default in Next.js 16.4.6) needs `children`, which `other/page.tsx`
// declares, to have a page or default there
// (server/lib/router-utils/normalize-catchall-routes.ts:156-215). This default
// does what Next.js's built-in parallel route default does
// (client/components/builtin/default.tsx).
export default function LayoutDeclaredDefault() {
  notFound();
}
