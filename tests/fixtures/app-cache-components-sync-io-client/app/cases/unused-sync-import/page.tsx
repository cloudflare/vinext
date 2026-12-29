import { Starter } from "./starter";

// Never true, but not foldable at build time, so the import stays.
const showStarter = (globalThis as { __vinextShowStarter?: boolean }).__vinextShowStarter === true;

// A Client Component the route imports but this render doesn't name, whose
// module evaluates synchronously, isn't loaded, so the import its module
// would start isn't waited for. Its stylesheet is still linked, as Next.js
// links a segment's CSS whether its Client Components render or not.
export default function Page() {
  return (
    <>
      {showStarter ? <Starter /> : null}
      <div id="page">static page</div>
    </>
  );
}
