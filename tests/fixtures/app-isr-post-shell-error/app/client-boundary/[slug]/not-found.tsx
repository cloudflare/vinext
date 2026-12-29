import { Suspense } from "react";
import { ClientDetails } from "./client-details";

// No error.tsx catches the client component's SSR error.
export default function NotFound() {
  return (
    <div>
      <p data-testid="boundary-not-found">not found</p>
      <Suspense fallback={<p data-testid="boundary-loading">loading</p>}>
        <ClientDetails />
      </Suspense>
    </div>
  );
}
