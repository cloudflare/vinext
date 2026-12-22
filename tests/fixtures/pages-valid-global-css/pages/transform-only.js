// A build emits no stylesheet for `?transform-only` (the query Vite gives a
// `?url` stylesheet's own import), so `vinext build` accepts this import. Vite's
// dev server injects it like any other stylesheet, so `vinext dev` rejects it.
import "../styles/global.scss?transform-only";

export default function TransformOnly() {
  return <div className="red-text">Transform only.</div>;
}
