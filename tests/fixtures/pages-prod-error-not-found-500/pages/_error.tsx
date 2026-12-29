function ErrorPage({ statusCode, loopNotEnded }: { statusCode?: number; loopNotEnded?: boolean }) {
  if (loopNotEnded) return <p id="error-loop-not-ended">error loop not ended</p>;
  return <p id="error-page">error page {statusCode}</p>;
}

// Errors from /error-loop, and the one this throws for them.
const LOOP_ERRORS = new Set(["error page loop", "error page failed"]);
// How many times this throws for one /error-loop request before it gives up.
const MAX_LOOP_THROWS = 3;

ErrorPage.getInitialProps = ({ res, err }: any) => {
  // Throws whenever it is given an error of the /error-loop chain, so the 404
  // page rendered for it fails and the server has to end the error render.
  // Each throw counts the rounds on the error it throws. If the server keeps
  // rendering the error page anyway, this stops throwing after a few rounds
  // and renders a marker, so the test fails at once instead of hanging.
  if (LOOP_ERRORS.has(err?.message)) {
    const loopThrows = (err.loopThrows ?? 0) + 1;
    if (loopThrows > MAX_LOOP_THROWS) return { loopNotEnded: true };
    throw Object.assign(new Error("error page failed"), { loopThrows });
  }
  const statusCode = res ? res.statusCode : err ? err.statusCode : 404;
  // Whether this lifecycle was given the render error (`ctx.err`).
  return { statusCode, ctxErr: err ? "present" : "none" };
};

export default ErrorPage;
