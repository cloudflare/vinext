import { fetchWithInvalidRevalidate } from "./actions";

export default function Page() {
  return (
    <form action={fetchWithInvalidRevalidate}>
      <button type="submit">submit</button>
    </form>
  );
}
