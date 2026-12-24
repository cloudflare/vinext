// Only the custom 404 page imports global CSS outside pages/_app.
import "../styles/global.css";

// Gives a middleware prefetch of /404's data URL the `x-middleware-skip` path.
export async function getServerSideProps() {
  return { props: {} };
}

export default function NotFound() {
  return <div className="red-text">This page could not be found.</div>;
}
