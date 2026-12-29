import { useEffect, useState } from "react";
import App, { type AppContext, type AppProps } from "next/app";
import { renderToString } from "react-dom/server";

type FixtureAppProps = AppProps & {
  err?: unknown;
  appTreeErr?: string;
  onAppTreeRender?: (err: unknown) => void;
};

function showErr(err: unknown): string {
  return err === undefined ? "none" : JSON.stringify(err);
}

// Next.js hydrates _app with __NEXT_DATA__.err as its `err` prop
// (client/index.tsx). The server render has no `err` prop, so this shows what
// the client passed only after hydration.
export default function FixtureApp({
  Component,
  pageProps,
  err,
  appTreeErr,
  onAppTreeRender,
}: FixtureAppProps) {
  const [hydratedErr, setHydratedErr] = useState("pending");
  useEffect(() => {
    setHydratedErr(showErr(err));
  }, [err]);
  if (onAppTreeRender) {
    onAppTreeRender(err);
    return null;
  }
  return (
    <>
      <p id="app-err">{hydratedErr}</p>
      <p id="app-tree-err">{appTreeErr ?? "not rendered"}</p>
      <Component {...pageProps} />
    </>
  );
}

// On a client navigation, render the AppTree Next.js passes here, as data
// libraries do, and show the `err` it gave _app. Next.js's wrapApp
// (client/index.tsx) gives every AppTree the error the page hydrated with.
FixtureApp.getInitialProps = async (appContext: AppContext) => {
  const appProps = await App.getInitialProps(appContext);
  if (typeof window === "undefined") return appProps;
  const { AppTree } = appContext;
  let appTreeErr = "not rendered";
  renderToString(
    <AppTree
      pageProps={appProps.pageProps}
      onAppTreeRender={(err: unknown) => {
        appTreeErr = showErr(err);
      }}
    />,
  );
  return { ...appProps, appTreeErr };
};
