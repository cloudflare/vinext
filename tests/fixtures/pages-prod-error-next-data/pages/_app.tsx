import { useEffect, useState } from "react";
import type { AppProps } from "next/app";

// Next.js hydrates _app with __NEXT_DATA__.err as its `err` prop
// (client/index.tsx). The server render has no `err` prop, so this shows what
// the client passed only after hydration.
export default function App({ Component, pageProps, err }: AppProps & { err?: unknown }) {
  const [hydratedErr, setHydratedErr] = useState("pending");
  useEffect(() => {
    setHydratedErr(err === undefined ? "none" : JSON.stringify(err));
  }, [err]);
  return (
    <>
      <p id="app-err">{hydratedErr}</p>
      <Component {...pageProps} />
    </>
  );
}
