// A custom 404 page that imports global CSS: its error differs from the one
// `/invalid` gets.
import "../styles/global.css";

export default function NotFound() {
  return <div className="red-text">Not found.</div>;
}
