import { Indirection } from "../indirection";

// Control: the same page shape as the others, without the first-render throw.
export default async function Page() {
  return (
    <>
      <p>This page never errors.</p>
      <Indirection>
        <Fine />
      </Indirection>
    </>
  );
}

async function Fine() {
  return null;
}
