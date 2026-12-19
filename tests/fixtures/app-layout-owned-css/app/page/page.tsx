import "./global2.css";
import Inner2 from "./inner2";
import PageClient from "./page-client";
import { cookies } from "next/headers";

export default async function DynamicCssPage() {
  await cookies();

  return (
    <>
      <p id="dynamic-css-global">Hello Global</p>
      <Inner2 />
      <PageClient />
    </>
  );
}
