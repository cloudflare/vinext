// `z-font` is imported before `a-font`, and both set `--font-order`: with
// both variable classes applied, `a-font`'s rule wins the cascade.
import { zFont } from "./z-font";
import { aFont } from "./a-font";

export const dynamic = "force-dynamic";

export default function Page() {
  return <h1 className={`${zFont.variable} ${aFont.variable}`}>Page F</h1>;
}
