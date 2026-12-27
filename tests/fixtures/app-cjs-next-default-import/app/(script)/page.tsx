import { CjsForm, CjsImage, CjsLink } from "cjs-next-components";

export const dynamic = "force-dynamic";

export default function Page() {
  return (
    <main>
      <p id="page">cjs next/* default import page</p>
      <CjsLink />
      <CjsImage />
      <CjsForm />
    </main>
  );
}
