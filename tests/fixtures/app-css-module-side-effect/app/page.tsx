// CSS Modules imported only for their side effects, with no bindings, from a
// Server Component and a Client Component: `next build` keeps their CSS with
// both webpack and Turbopack.
import "../styles/server-direct.module.css";
import "../lib/server-chained";
import styles from "../styles/used.module.css";
import { ClientPanel } from "./client-panel";

export default function Page() {
  return (
    <main className={styles.used}>
      <ClientPanel />
    </main>
  );
}
