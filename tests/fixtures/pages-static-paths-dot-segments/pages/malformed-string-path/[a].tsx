// A string path is already encoded, so Next.js decodes each segment, and a
// malformed escape fails the build (build/static-paths/pages.ts).
export async function getStaticPaths() {
  return { paths: ["/malformed-string-path/%ZZ"], fallback: false };
}

export async function getStaticProps({ params }: { params: { a: string } }) {
  return { props: { a: params.a } };
}

export default function MalformedStringPathPage({ a }: { a: string }) {
  return <main>Malformed string path a={a}</main>;
}
