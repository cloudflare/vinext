import "data:text/css,.e-data{color:rgb(255,0,0);background-color:rgb(255,0,0)}";
import styles from "./e.module.css";

// The data URL stylesheet (a virtual module) comes before the CSS module, so
// the CSS module's background wins and the data URL's color stays.
export default function EPage() {
  return (
    <p id="e" className={`e-data ${styles.class}`}>
      Hello E
    </p>
  );
}
