import { Hang } from "./hang";

// Never true, but not foldable at build time, so the import stays.
const showHang = (globalThis as { __vinextShowHang?: boolean }).__vinextShowHang === true;

// A Client Component the route imports but this render doesn't name isn't
// waited for, however long its module takes to evaluate.
export default function Page() {
  return (
    <>
      {showHang ? <Hang /> : null}
      <div id="page">static page</div>
    </>
  );
}
