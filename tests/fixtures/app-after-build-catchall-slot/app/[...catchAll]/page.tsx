import { after } from "next/server";

export default function CatchAll() {
  after(() => {
    throw new Error('My cool error thrown inside after on route "/baz"');
  });
  return <div>Catch-all page</div>;
}
