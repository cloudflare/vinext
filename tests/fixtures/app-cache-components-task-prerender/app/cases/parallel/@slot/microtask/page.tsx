import { getSentinelValue } from "../../../../getSentinelValue";

export default async function Page() {
  await Promise.resolve();
  return <div id="page-slot">{getSentinelValue()}</div>;
}
