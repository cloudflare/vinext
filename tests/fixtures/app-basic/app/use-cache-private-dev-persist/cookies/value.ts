import { cookies } from "next/headers";

export async function getPrivateCookieValue() {
  "use cache: private";
  const cookie = (await cookies()).get("use-cache-private-cookie")?.value;
  return `${cookie}:${Math.random()}`;
}
