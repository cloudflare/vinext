import { getShortLivedValue } from "../_lib/short-lived";

export default async function Page() {
  return <main>Blocks on the same short-lived cache: {await getShortLivedValue()}</main>;
}
