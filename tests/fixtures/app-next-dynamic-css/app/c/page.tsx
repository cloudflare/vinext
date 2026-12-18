import styles from "./c.module.css";
import "./c-global.css";

// The global stylesheet comes after the CSS module, so its rule wins.
export default function CPage() {
  return (
    <p id="c" className={`c-global ${styles.class}`}>
      Hello C
    </p>
  );
}
