import { LucideProvider, Monitor } from "node-cjs-icons";
import ClientIcons from "./client";

export default function Page() {
  return (
    <main>
      <section id="server">
        <LucideProvider color="red">
          <Monitor />
        </LucideProvider>
      </section>
      <ClientIcons />
    </main>
  );
}
