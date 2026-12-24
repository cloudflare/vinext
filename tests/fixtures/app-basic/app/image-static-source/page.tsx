import Image from "next/image";
import source from "./source.png";

// A statically imported image: the build emits it under /_next/static/media,
// and next/image requests it from /_next/image as a static source.
export default function ImageStaticSourcePage() {
  return (
    <main>
      <h1>Image Static Source</h1>
      <Image id="static-source" alt="static source" src={source} />
    </main>
  );
}
