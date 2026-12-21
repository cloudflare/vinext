// Global CSS from node_modules and a CSS Module that imports global CSS are
// both allowed outside pages/_app. `?inline` imports the stylesheet as a
// string, and a build emits no stylesheet for `?transform-only` (the query
// Vite gives a `?url` stylesheet's own import), so neither adds global CSS.
import "fake-global-css/style.css";
import styles from "../styles/index.module.css";
import inlineCss from "../styles/global.scss?inline";
import "../styles/global.scss?transform-only";

export const inlineCssLength = inlineCss.length;

export default function Home() {
  return <div className={`red-text vendor-text ${styles.blueText}`}>This text should be red.</div>;
}
