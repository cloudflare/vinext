import { goToProduct, goToStaticPage } from "../../actions";
import { Params } from "../../params";

export default function Page() {
  return (
    <>
      <Params />
      <form action={goToProduct}>
        <button id="to-product">Go to product</button>
      </form>
      <form action={goToStaticPage}>
        <button id="to-static">Go to static page</button>
      </form>
    </>
  );
}
