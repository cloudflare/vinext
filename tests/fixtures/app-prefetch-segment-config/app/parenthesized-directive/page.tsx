// A string in parentheses is an ordinary expression statement, not a
// directive, so this page is still a Server Component.
("use client");

export const prefetch = "auto";

export default function Page() {
  return <p>Parenthesized directive page</p>;
}
