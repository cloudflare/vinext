import { ShallowWrite } from "./shallow-write";

export default function Page() {
  return (
    <>
      <p id="active-page">shallow-on-mount</p>
      <ShallowWrite />
    </>
  );
}
