// The page component throws while rendering on the server.
export default function RenderThrow(): never {
  throw new Error("intentional render throw with a secret detail");
}

export function getServerSideProps() {
  return { props: {} };
}
