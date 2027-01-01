import { getImageProps } from "next/image";

// getImageProps has no image config context, so Next.js checks the query only
// in dev, where its inlined image options carry localPatterns.
export default function Page() {
  const { props } = getImageProps({ src: "/test.png?v=1", alt: "test", width: 100, height: 100 });
  return <img {...props} />;
}
