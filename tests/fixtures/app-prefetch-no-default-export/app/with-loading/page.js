// A page module with only named exports, below a loading boundary.
export const dynamic = "force-dynamic";

export function WithLoadingPage() {
  return <p>with loading</p>;
}
