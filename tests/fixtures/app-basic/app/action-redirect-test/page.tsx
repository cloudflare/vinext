import { permanentRedirect, RedirectType } from "next/navigation";
import RedirectForm from "./redirect-form";

export default function ActionRedirectTest() {
  return (
    <div>
      <h1>Action Redirect Test</h1>
      <p>Clicking the button should invoke a server action that calls redirect().</p>
      <RedirectForm />
      <form
        action={async (formData: FormData) => {
          "use server";
          if (formData.get("type") === "replace") {
            permanentRedirect("/about", RedirectType.replace);
          }
          permanentRedirect("/about");
        }}
      >
        <button type="submit">Permanent redirect</button>
        <button type="submit" name="type" value="replace">
          Permanent redirect with replace
        </button>
      </form>
    </div>
  );
}
