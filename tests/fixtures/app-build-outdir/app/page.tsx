import { heading } from "../lib/heading";

// Built with Vite's `build.outDir` set: the whole build output, prerendered
// routes included, must land under that directory.
export default function HomePage() {
  return <h1 id="build-outdir-app">{heading}</h1>;
}
