// Every route that renders `side` matches its page, so Next never renders
// this default and doesn't check its config.
export const revalidate = "1";

export default function SideDefault() {
  return null;
}
