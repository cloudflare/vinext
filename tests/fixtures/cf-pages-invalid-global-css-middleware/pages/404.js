// A custom 404 page that imports global CSS: it fails like any page would,
// wherever Next.js renders it.
import "../styles/global.css";

export default function NotFound() {
  return <div className="red-text">Not found.</div>;
}
