import { getSentinelValue } from "../../getSentinelValue";

export default function NotFound() {
  return <div id="page">{getSentinelValue()}</div>;
}
