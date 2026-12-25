import { Indirection } from "../indirection";

// Control: a page whose final render errors too, so its error is the route's.
export default async function Page() {
  return (
    <>
      <p>This page errors on every render.</p>
      <Indirection>
        <ErrorEveryTime />
      </Indirection>
    </>
  );
}

async function ErrorEveryTime(): Promise<null> {
  throw new Error("BOOM (every render)");
}
