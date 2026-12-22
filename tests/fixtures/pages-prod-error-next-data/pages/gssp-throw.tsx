// getServerSideProps throws, so the production server renders the error page
// with the render error. Next.js puts serializeError(dev=false, err) into
// __NEXT_DATA__.err (packages/next/src/server/render.tsx).
export default function GsspThrow() {
  return <div>This page never renders.</div>;
}

export async function getServerSideProps() {
  throw new Error("intentional gSSP throw with a secret detail");
}
