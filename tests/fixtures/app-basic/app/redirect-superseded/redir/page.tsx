import { redirect } from "next/navigation";

export default function RedirectSupersededRedirPage() {
  redirect("/redirect-superseded/redir/index");
}
