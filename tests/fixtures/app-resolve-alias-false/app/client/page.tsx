import { PerCompilerValues } from "./per-compiler";
import { ClientValues } from "./values";

export default function Page() {
  return (
    <>
      <ClientValues />
      <PerCompilerValues />
    </>
  );
}
