import { Navbar } from "./navbar";

// The root not-found page shows the same client navbar as the root layout.
export default function NotFound() {
  return (
    <main>
      <Navbar />
      <p data-testid="not-found">not found</p>
    </main>
  );
}
