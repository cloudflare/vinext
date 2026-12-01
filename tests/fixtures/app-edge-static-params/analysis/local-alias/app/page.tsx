// Next.js' analyzer reads a specifier's local name, so this fails its build
// (error E42) although no runtime export is named generateStaticParams.
export const runtime = "edge";

function generateStaticParams() {
  return [{}];
}

export { generateStaticParams as staticParams };

export default function Home() {
  return null;
}
