import { useRouter } from "next/router";

// With an app directory Next.js answers a path no route serves with the App
// not-found page, so this 404 fails for any path but its own.
export default function NotFound() {
  const { asPath } = useRouter();
  if (asPath !== "/404") throw new Error(`404 page rendered for ${asPath}`);
  return <div id="route">pages not found</div>;
}
