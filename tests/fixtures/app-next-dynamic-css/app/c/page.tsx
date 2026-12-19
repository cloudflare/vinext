import styles from "./c.module.css";
import "./c-global.css";
import after from "./c-after.module.css";

// Stylesheets apply in import order: the global stylesheet overrides the CSS
// module before it, and the CSS module after it overrides the global one.
export default function CPage() {
  return (
    <p id="c" className={`${styles.class} c-global ${after.class}`}>
      Hello C
    </p>
  );
}
