// The issue's CommonJS packages in a hybrid app's Pages routes, where
// @vitejs/plugin-rsc converts CommonJS dependencies in the `ssr` environment.
import voidElements, { hr } from "cjs-void-elements";
import { hljs, loadCore } from "cjs-highlight";

export default function HomePage() {
  return (
    <>
      <p id="default-import">br is void: {String(voidElements.br)}</p>
      <p id="named-import">hr is void: {String(hr)}</p>
      <p id="required-files">
        {hljs.highlight("xml", "<a/>")} {String(loadCore() === hljs)}
      </p>
    </>
  );
}

export function getServerSideProps() {
  return { props: {} };
}
