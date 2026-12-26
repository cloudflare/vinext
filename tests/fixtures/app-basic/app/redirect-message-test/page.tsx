import { redirect } from "next/navigation";

// Next.js throws redirect() as an Error whose message is exactly
// "NEXT_REDIRECT" (the URL is only in the digest). Libraries such as Payload
// CMS compare the message to rethrow redirects.
export default function RedirectMessagePage() {
  try {
    redirect("/about");
  } catch (error) {
    if ((error as Error).message === "NEXT_REDIRECT") throw error;
    return <p id="redirect-message">{(error as Error).message}</p>;
  }
}
