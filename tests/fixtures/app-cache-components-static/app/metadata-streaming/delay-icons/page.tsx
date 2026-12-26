// Ported from Next.js: test/e2e/app-dir/metadata-icons/app/custom-icon/delay-icons/page.tsx
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-icons/app/custom-icon/delay-icons/page.tsx
import { connection } from "next/server";

export default function Page() {
  return <h1>Delay Icons</h1>;
}

export async function generateMetadata() {
  await connection();
  // Delay until after the shell is flushed so that the tags end up in the body.
  await new Promise((resolve) => setTimeout(resolve, 10));
  return {
    description: "long text description".repeat(1000),
    icons: {
      icon: `/heart.png`,
    },
  };
}
