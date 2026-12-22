import { revalidatePath } from "next/cache";

// revalidatePath() lowers the route's collected revalidate to 0 before it
// throws, so nothing is written even when the handler catches the error.
export const revalidate = false;

export async function GET() {
  try {
    revalidatePath("/");
  } catch {
    // Dropped, as a handler may.
  }
  return new Response("revalidated a path");
}
