import { redirect } from "next/navigation";

// No segment config: stored with its 307 and location, except in a static
// export, which can't send either.
export default function Page() {
  redirect("/");
}
