function App(props: any) {
  const { Component } = props;
  const hasPageProps = Object.hasOwn(props, "pageProps");

  if (typeof window !== "undefined") {
    const records = ((window as any).__APP_PROPS_RECORDS__ ??= []);
    const record = {
      pathname: window.location.pathname,
      hasPageProps,
    };
    const previous = records.at(-1);
    if (previous?.pathname !== record.pathname || previous?.hasPageProps !== record.hasPageProps) {
      records.push(record);
    }
  }

  return (
    <>
      <nav>
        <button id="to-missing" type="button" onClick={() => props.router.push("/missing")}>
          missing
        </button>{" "}
        <button id="to-missing-two" type="button" onClick={() => props.router.push("/missing-two")}>
          missing two
        </button>{" "}
        <button
          id="to-with-page-props"
          type="button"
          onClick={() => props.router.push("/with-page-props")}
        >
          app props
        </button>{" "}
        <button id="to-page-gip" type="button" onClick={() => props.router.push("/page-gip")}>
          page getInitialProps
        </button>{" "}
        <button
          id="to-null-page-props"
          type="button"
          onClick={() => props.router.push("/null-page-props")}
        >
          null pageProps
        </button>{" "}
        <button
          id="to-string-page-props"
          type="button"
          onClick={() => props.router.push("/string-page-props")}
        >
          string pageProps
        </button>{" "}
        <button id="to-gsp-string" type="button" onClick={() => props.router.push("/gsp-string")}>
          gSP string pageProps
        </button>{" "}
        <button id="to-gssp-array" type="button" onClick={() => props.router.push("/gssp-array")}>
          gSSP array pageProps
        </button>
      </nav>
      <div id="has-page-props">{String(hasPageProps)}</div>
      <div id="page-props-json">
        {hasPageProps ? (JSON.stringify(props.pageProps) ?? "undefined") : "absent"}
      </div>
      <div id="app-extra">{props.appExtra}</div>
      <div id="app-router-pathname">{props.router?.pathname ?? "missing-router"}</div>
      <Component {...(props.pageProps ?? {})} />
    </>
  );
}

App.getInitialProps = async ({ Component, ctx }: any) => {
  // A `pages/404` can't read the request in Next.js, but the custom App's
  // getInitialProps still runs when the 404 is drawn under it. middleware.ts
  // sets the same cookie on these paths with `?mwd`; Next.js sends it once.
  if (
    ctx.asPath?.startsWith("/missing-set-cookie") ||
    ctx.asPath?.startsWith("/gsp-cookie/not-found-set-cookie")
  ) {
    ctx.res?.setHeader("Set-Cookie", ["d=1; Path=/", "d=1; Path=/"]);
  }
  // A replacement keeps middleware's cookie first; an appended copy follows.
  if (ctx.asPath?.startsWith("/gsp-cookie/not-found-append-cookie")) {
    ctx.res?.setHeader("Set-Cookie", "h=1; Path=/");
    ctx.res?.appendHeader("Set-Cookie", "d=1; Path=/");
  }
  if (ctx.asPath === "/gssp-not-found" && ctx.res) {
    ctx.res.setHeader("Cache-Control", "public, s-maxage=60");
  }
  if (ctx.asPath === "/gssp-not-found?end=true" && ctx.pathname === "/_error" && ctx.res) {
    ctx.res.statusCode = 404;
    ctx.res.end("ended by App.getInitialProps");
    return {};
  }
  if (ctx.pathname === "/gsp-sent-response" && ctx.res) {
    ctx.res.writeHead(302, { Location: "/missing" });
    ctx.res.end();
    return { appExtra: "custom-extra" };
  }
  if (ctx.pathname === "/missing" || ctx.pathname === "/missing-two") {
    return { appExtra: "custom-extra" };
  }
  if (ctx.pathname === "/null-page-props") {
    return { appExtra: "custom-extra", pageProps: null };
  }
  if (ctx.pathname === "/string-page-props") {
    return { appExtra: "custom-extra", pageProps: "hi" };
  }
  if (ctx.pathname === "/gsp-string") {
    return { appExtra: "custom-extra", pageProps: "hi" };
  }
  if (ctx.pathname === "/gssp-array") {
    return { appExtra: "custom-extra", pageProps: ["first", "second"] };
  }

  const pageProps = Component.getInitialProps
    ? await Component.getInitialProps(ctx)
    : { fromApp: "from-app" };
  return { appExtra: "custom-extra", pageProps };
};

export default App;
