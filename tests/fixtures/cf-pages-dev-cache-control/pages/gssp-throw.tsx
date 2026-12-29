// getServerSideProps throws, so the development Worker renders the error page
// with the render error. Next.js puts serializeError(dev=true, err), which is
// errorToJSON, into its __NEXT_DATA__.err (packages/next/src/server/render.tsx).
export function getServerSideProps(): never {
  throw new Error("intentional development gSSP throw");
}

export default function GsspThrow() {
  return <p>never renders</p>;
}
