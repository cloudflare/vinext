import { ClientNavigation } from "../client-navigation";

export default function InterceptSubtreePage() {
  return (
    <>
      <p id="intercept-subtree-page">intercept subtree</p>
      <ClientNavigation
        paths={["/intercept-subtree/photo/anything", "/intercept-subtree/kept/1"]}
      />
    </>
  );
}
