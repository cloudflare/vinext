// A getServerSideProps page whose client graph imports global CSS. `next dev`
// loads (and so compiles) it before a middleware prefetch's skip response.
import { theme } from "../components/theme.js";

export async function getServerSideProps() {
  return { props: {} };
}

export default function Invalid() {
  return <div className={theme}>This text should be red.</div>;
}
