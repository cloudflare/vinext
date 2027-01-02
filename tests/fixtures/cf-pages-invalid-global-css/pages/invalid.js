// A page whose getServerSideProps redirects. `next dev` fails the page's
// compilation on the css-global error of the module it imports, so neither
// the page nor its data request answers with the redirect.
import { theme } from "../components/theme.js";

export async function getServerSideProps() {
  return { redirect: { destination: "/", permanent: false } };
}

export default function Invalid() {
  return <div className={theme}>This text should be red.</div>;
}
