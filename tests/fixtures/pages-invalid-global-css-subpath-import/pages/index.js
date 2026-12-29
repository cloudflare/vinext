// An extensionless specifier that package.json#imports maps to global CSS.
import "#global";

export default function Home() {
  return <div className="red-text">This text should be red.</div>;
}
