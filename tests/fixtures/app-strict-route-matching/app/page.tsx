import { ClientNavigation } from "./client-navigation";

const navigationPaths = [
  "/named-catchall/anything",
  "/named-only-catchalls/anything",
  "/split-matcher/anything",
  "/literal-dynamic/specific",
  "/deep-default/anything",
  "/intercepted-children/anything",
];

export default function Page() {
  return (
    <>
      <p id="home">home</p>
      <ClientNavigation paths={navigationPaths} />
    </>
  );
}
