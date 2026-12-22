// With an app/ directory, Next.js does not check where Pages Router global
// CSS is imported from, so this builds.
import "../styles/global.scss";

export default function Home() {
  return <div className="red-text">This text should be red.</div>;
}
