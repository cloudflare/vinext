import { cookies } from "next/headers";

export default async function NotFound() {
  const cookieStore = await cookies();
  return <main>Not found, with {cookieStore.size} cookies outside Suspense</main>;
}
