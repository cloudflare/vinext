import type { IncomingMessage, ServerResponse } from "node:http";

// The error page itself fails: with `?end-in-hook` its getInitialProps ends the
// response, and otherwise its render throws, so the dev server falls back to
// plain text.
export default function ErrorPage(): never {
  throw new Error("error page failure");
}

ErrorPage.getInitialProps = ({ req, res }: { req?: IncomingMessage; res?: ServerResponse }) => {
  if (req?.url?.includes("end-in-hook") && res) {
    res.statusCode = 500;
    res.end("ended in getInitialProps");
  }
  return {};
};
