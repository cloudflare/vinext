import { permanentRedirect } from "next/navigation";

// permanentRedirect() also throws an Error whose message is exactly
// "NEXT_REDIRECT", as in Next.js.
export default function PermanentRedirectMessagePage() {
  try {
    permanentRedirect("/about");
  } catch (error) {
    if ((error as Error).message === "NEXT_REDIRECT") throw error;
    return <p id="redirect-message">{(error as Error).message}</p>;
  }
}
