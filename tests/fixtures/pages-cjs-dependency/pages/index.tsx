// Importing CommonJS-only packages from node_modules must work in Pages
// Router SSR, as it does in Next.js (issue #585).
import voidElements, { hr } from "cjs-void-elements";
import { hljs, loadCore } from "cjs-highlight";
import { format } from "esm-module-entry";

export default function HomePage() {
  return (
    <>
      <p id="default-import">br is void: {String(voidElements.br)}</p>
      <p id="named-import">hr is void: {String(hr)}</p>
      <p id="required-files">
        {hljs.highlight("xml", "<a/>")} {String(loadCore() === hljs)}
      </p>
      <p id="esm-entry">module entry: {format}</p>
    </>
  );
}

export function getServerSideProps() {
  return { props: {} };
}
