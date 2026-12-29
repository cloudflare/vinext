import nextDynamic from "next/dynamic";

// A server component only `next/dynamic` reaches: it hasn't run yet when a
// cold request looks up the route's fonts.
const LazyFont = nextDynamic(() => import("./lazy-font"));

export const dynamic = "force-dynamic";

export default function Page() {
  return (
    <LazyFont>
      <h1>Page E</h1>
    </LazyFont>
  );
}
