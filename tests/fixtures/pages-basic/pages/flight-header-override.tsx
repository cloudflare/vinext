// Middleware rebuilds the request headers from scratch for this route, without
// the flight headers, which the page still sees.
interface Props {
  rsc: string | null;
  prefetch: string | null;
  middlewareHeader: string | null;
}

export default function FlightHeaderOverridePage({ rsc, prefetch, middlewareHeader }: Props) {
  return (
    <div>
      <p id="rsc">{rsc ?? "null"}</p>
      <p id="prefetch">{prefetch ?? "null"}</p>
      <p id="middleware-header">{middlewareHeader ?? "null"}</p>
    </div>
  );
}

export async function getServerSideProps({
  req,
}: {
  req: { headers: Record<string, string | undefined> };
}) {
  return {
    props: {
      rsc: req.headers.rsc ?? null,
      prefetch: req.headers["next-router-prefetch"] ?? null,
      middlewareHeader: req.headers["x-from-middleware"] ?? null,
    },
  };
}
