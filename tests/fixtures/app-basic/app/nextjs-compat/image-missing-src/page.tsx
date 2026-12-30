import Image, { type ImageProps } from "next/image";
import LegacyImage from "next/legacy/image";

// The types require `src`, but a value from an API can still be missing at runtime.
const missing = undefined as unknown as ImageProps["src"];
const nullSrc = null as unknown as ImageProps["src"];

export default function ImageMissingSrcPage() {
  return (
    <main>
      <h1>Image Missing Src</h1>
      <Image id="missing-src" src={missing} alt="" width={200} height={300} />
      <Image id="null-src" src={nullSrc} alt="" width={200} height={300} />
      <Image id="empty-string-src" src="" alt="" width={200} height={300} />
      <LegacyImage id="legacy-missing-src" src={missing} alt="" width={200} height={300} />
      <Image id="with-src" src="/transparent-image.svg" alt="" width={200} height={300} />
    </main>
  );
}
