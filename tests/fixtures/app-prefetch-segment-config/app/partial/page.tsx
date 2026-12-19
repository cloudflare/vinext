// Vinext treats "partial" like "auto": a static prefetch.
export const prefetch = "partial";

export default function Page() {
  return <p id="partial">Prefetch partial page</p>;
}
