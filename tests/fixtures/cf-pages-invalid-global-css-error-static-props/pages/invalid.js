// A page whose client graph imports global CSS: `next dev` renders `_error`
// for it and for its data request.
import { theme } from "../components/theme.js";

export async function getServerSideProps() {
  return { props: {} };
}

export default function Invalid() {
  return <div className={theme}>This text should be red.</div>;
}
