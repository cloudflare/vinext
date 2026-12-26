// `?direct` only skips the stylesheet in Vite's dev server: a build still
// emits it as global CSS.
import "../styles/global.scss?direct";

export default function Home() {
  return <div className="red-text">This text should be red.</div>;
}
