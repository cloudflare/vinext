import { recordedSideEffects } from "../side-effect-module";

// Reads the calls on every request, so it shows whether the API route module
// has run yet: it loads on its first request, not at server startup.
export function getServerSideProps() {
  return { props: { calls: recordedSideEffects() } };
}

export default function Live({ calls }: { calls: string[] }) {
  return <p id="live-calls">{calls.join(",")}</p>;
}
