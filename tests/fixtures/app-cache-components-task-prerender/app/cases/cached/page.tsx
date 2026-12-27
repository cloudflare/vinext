import { getSentinelValue } from "../../getSentinelValue";

async function readCached() {
  "use cache";
  return getSentinelValue();
}

export default async function Page() {
  // The only wait is a "use cache" read, which settles without a timer.
  const value = await readCached();
  return <div id="cached">{value}</div>;
}
