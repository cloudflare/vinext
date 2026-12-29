// Global CSS outside the project root, imported by a page inside it: webpack
// accepts it (allowedPagesGlobalCSSPath with allowedPagesGlobalCSSIssuer).
import "../../shared/global.css";

export default function Home() {
  return <div className="outside-root-text">Styled from outside the root.</div>;
}
