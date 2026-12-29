// Used by pages-router.test.ts. getServerSideProps sets a non-200 status
// (401, or the one in `?status=`) and two cookies on `res`. Next.js keeps both
// on the HTML response and on the
// `/_next/data/<buildId>/gssp-status-cookies.json` response. `?bigint=1` adds
// a prop JSON can't serialize. `?redirect=1` returns a redirect after setting
// the status, which Next.js keeps on the data response. `matchedPath` is the
// `x-nextjs-matched-path` header Next.js sets on a data request's `res` before
// the page renders. `?framing=1` sets body-framing headers on `res`, which a
// response sent with no body must drop.
export function getServerSideProps({
  query,
  res,
}: {
  query: { status?: string; bigint?: string; redirect?: string; framing?: string };
  res: {
    statusCode: number;
    getHeader(name: string): unknown;
    setHeader(name: string, value: string | string[]): void;
  };
}) {
  const matchedPath = res.getHeader("x-nextjs-matched-path") ?? null;
  res.statusCode = query.status ? Number(query.status) : 401;
  res.setHeader("Set-Cookie", ["a=1; Path=/", "b=2; Path=/"]);
  if (query.framing) {
    res.setHeader("Content-Length", "7");
    res.setHeader("Content-Encoding", "gzip");
  }
  if (query.redirect) return { redirect: { destination: "/about", permanent: false } };
  return {
    props: query.bigint
      ? { gated: true, matchedPath, big: BigInt(1) }
      : { gated: true, matchedPath },
  };
}

export default function GsspStatusCookiesPage({ gated }: { gated: boolean }) {
  return <p id="gated">{String(gated)}</p>;
}
