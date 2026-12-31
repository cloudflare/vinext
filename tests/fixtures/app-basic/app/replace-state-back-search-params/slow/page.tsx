import { connection } from "next/server";

// Stays pending long enough for the test to press Back while the navigation
// to it is still in flight.
export default async function ReplaceStateBackSearchParamsSlow() {
  await connection();
  await new Promise((resolve) => setTimeout(resolve, 5000));
  return <h1 id="page-slow">slow</h1>;
}
