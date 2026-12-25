import { cookies } from "next/headers";

export default async function Page() {
  const cookieStore = await cookies();
  return <main>Blocks on cookies() outside Suspense: {cookieStore.size}</main>;
}
