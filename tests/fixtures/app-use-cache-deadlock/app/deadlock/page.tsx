import { getData } from "../../lib/data";
import { dedupe } from "../../lib/dedupe";

export default async function Page() {
  const value = await dedupe("k", () => getData());
  return <p>{String(value)}</p>;
}
