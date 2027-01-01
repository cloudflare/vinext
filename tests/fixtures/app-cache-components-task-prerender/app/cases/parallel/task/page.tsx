import { getSentinelValue } from "../../../getSentinelValue";

export default function Page() {
  return <div id="page-children">{getSentinelValue()}</div>;
}
