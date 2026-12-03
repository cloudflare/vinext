// Ported from Next.js: test/e2e/app-document-import-order/pages/index.js
import sideEffect from "../side-effect-module";

// vinext: copy the calls so a later _error side effect cannot change them.
const sideEffects = [...sideEffect("page")];

export default function Page() {
  return (
    <div>
      {sideEffects.map((arg) => (
        <p key={arg} className="side-effect-calls">
          {arg}
        </p>
      ))}
    </div>
  );
}

Page.getInitialProps = () => ({});
