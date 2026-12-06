// Renders per request. An encoded spelling like `%61dmin` is canonicalized to
// `admin` at the request boundary, so the server renders this page for it.
export const dynamic = "force-dynamic";

export default function OptimisticEncodedAdminPage() {
  return <p id="admin-page">Admin</p>;
}
