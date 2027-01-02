import { ClientErrorFirstTime } from "./client-error-first-time";

export default async function Page() {
  return (
    <>
      <p>
        This page's Client Component errors during the prospective render during build. It errors on
        the first render during dev.
      </p>
      <ClientErrorFirstTime />
    </>
  );
}
