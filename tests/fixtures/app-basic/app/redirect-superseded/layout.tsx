import Link from "next/link";

// A page redirect() followed on the client must not cancel a
// navigation the user starts while the redirect target is still loading.
export default function RedirectSupersededLayout({ children }: { children: React.ReactNode }) {
  return (
    <div>
      <nav>
        <Link href="/redirect-superseded/redir" id="to-redir">
          Redirecting page
        </Link>{" "}
        <Link href="/redirect-superseded/home" id="to-home" prefetch={false}>
          Home
        </Link>
      </nav>
      {children}
    </div>
  );
}
