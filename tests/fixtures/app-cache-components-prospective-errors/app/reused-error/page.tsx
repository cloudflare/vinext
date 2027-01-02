import { Indirection } from "../indirection";

// Control: one error object, thrown until it carries a digest. Next.js's
// prospective render never gives it one, so its final render throws it too.
const error = new Error("BOOM (reused error)");

export default async function Page() {
  return (
    <>
      <p>This page throws the same error object until it carries a digest.</p>
      <Indirection>
        <ErrorWithoutDigest />
      </Indirection>
    </>
  );
}

async function ErrorWithoutDigest(): Promise<null> {
  if (!("digest" in error)) throw error;
  return null;
}
