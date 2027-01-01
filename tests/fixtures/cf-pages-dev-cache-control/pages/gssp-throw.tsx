// getServerSideProps throws, so the development Worker renders the error page
// with the render error. Next.js puts serializeError(dev=true, err), which is
// errorToJSON, into its __NEXT_DATA__.err (packages/next/src/server/render.tsx).
// The message carries a color (CSI) and a hyperlink (OSC 8), which
// errorToJSON strips with strip-ansi.
export function getServerSideProps(): never {
  throw new Error(
    "\u001b[31mintentional\u001b[39m development gSSP throw, see " +
      "\u001b]8;;https://example.com/docs\u0007docs\u001b]8;;\u0007",
  );
}

export default function GsspThrow() {
  return <p>never renders</p>;
}
