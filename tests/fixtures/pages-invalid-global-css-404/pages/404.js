// Only the custom 404 page imports global CSS outside pages/_app.
import "../styles/global.css";

export default function NotFound() {
  return <div className="red-text">This page could not be found.</div>;
}
