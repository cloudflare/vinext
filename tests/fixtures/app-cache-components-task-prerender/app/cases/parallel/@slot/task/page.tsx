import { getSentinelValue } from "../../../../getSentinelValue";

export default async function Page() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  return <div id="page-slot">{getSentinelValue()}</div>;
}
