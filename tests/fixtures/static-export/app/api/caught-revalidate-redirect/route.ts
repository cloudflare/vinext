import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

// revalidatePath() lowers the route's collected revalidate to 0 before it
// throws, so the redirect that follows is dynamic too: nothing is written.
export const revalidate = false;

export async function GET() {
  try {
    revalidatePath("/");
  } catch {
    // Dropped, as a handler may.
  }
  redirect("/api/json");
}
