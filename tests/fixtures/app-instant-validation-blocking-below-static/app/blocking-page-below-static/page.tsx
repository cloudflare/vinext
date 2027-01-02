import { connection } from "next/server";

export const instant = false;

export default async function Page() {
  await connection();
  return (
    <main>
      <p>
        This is a blocking page configured with <code>instant = false</code>, below a layout with{" "}
        <code>instant = true</code>, so it still has to produce a static shell.
      </p>
    </main>
  );
}
