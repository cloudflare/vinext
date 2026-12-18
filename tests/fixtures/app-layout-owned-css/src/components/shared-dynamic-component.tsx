import "../../app/page/global.css";
import "../../app/page/query.css?cache=shared";
import base from "../../app/page/base.module.css";
import styles from "../../app/page/component.module.css";

export default function SharedDynamicComponent() {
  return (
    <p
      id="dynamic-css-shared-component"
      className={`dynamic-css-global dynamic-css-query ${base.class} ${styles.class}`}
    >
      Hello Shared Component
    </p>
  );
}
