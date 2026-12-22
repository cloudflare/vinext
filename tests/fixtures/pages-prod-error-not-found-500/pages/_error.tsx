function ErrorPage({ statusCode }: { statusCode?: number }) {
  return <p id="error-page">error page {statusCode}</p>;
}

// Errors from /error-loop, and the one this throws for them.
const LOOP_ERRORS = new Set(["error page loop", "error page failed"]);

ErrorPage.getInitialProps = ({ res, err }: any) => {
  // Throws whenever it is given an error of the /error-loop chain, so the 404
  // page rendered for it fails and the server has to end the error render.
  if (LOOP_ERRORS.has(err?.message)) throw new Error("error page failed");
  const statusCode = res ? res.statusCode : err ? err.statusCode : 404;
  return { statusCode };
};

export default ErrorPage;
