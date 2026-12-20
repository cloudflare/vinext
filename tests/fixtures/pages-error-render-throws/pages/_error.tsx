// The error page itself fails, so the dev server falls back to plain text.
export default function ErrorPage(): never {
  throw new Error("error page failure");
}
