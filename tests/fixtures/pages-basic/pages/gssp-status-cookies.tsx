// Used by pages-router.test.ts. getServerSideProps sets a non-200 status and
// two cookies on `res`. Next.js keeps both on the HTML response and on the
// `/_next/data/<buildId>/gssp-status-cookies.json` response.
export function getServerSideProps({
  res,
}: {
  res: { statusCode: number; setHeader(name: string, value: string[]): void };
}) {
  res.statusCode = 401;
  res.setHeader("Set-Cookie", ["a=1; Path=/", "b=2; Path=/"]);
  return { props: { gated: true } };
}

export default function GsspStatusCookiesPage({ gated }: { gated: boolean }) {
  return <p id="gated">{String(gated)}</p>;
}
