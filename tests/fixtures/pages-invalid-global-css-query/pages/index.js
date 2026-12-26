// A query Vite still compiles as CSS doesn't make global CSS allowed here.
import "../styles/global.scss?theme=dark";

export default function Home() {
  return <div className="red-text">This text should be red.</div>;
}
