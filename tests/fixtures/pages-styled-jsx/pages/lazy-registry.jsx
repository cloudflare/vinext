import dynamic from "next/dynamic";

// The page itself never imports styled-jsx: the first import happens while
// the page renders.
const RegistryUser = dynamic(() => import("../components/registry-user"));

export default function Page() {
  return <RegistryUser />;
}
