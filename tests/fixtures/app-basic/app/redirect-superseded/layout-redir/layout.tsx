import { Suspense } from "react";
import { redirect } from "next/navigation";

async function RedirectAway(): Promise<never> {
  await Promise.resolve();
  redirect("/redirect-superseded/redir/index");
}

// The layout's own redirect boundary catches this redirect. The layout is
// kept by the client when it navigates between its pages.
export default function RedirectSupersededLayoutRedirLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <section>
      <Suspense fallback={null}>
        <RedirectAway />
      </Suspense>
      {children}
    </section>
  );
}
