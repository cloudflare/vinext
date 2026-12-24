// CSS Modules imported only for their side effects, with no bindings: both
// `next build --webpack` and `next build` (Turbopack) keep their CSS, since
// webpack marks every CSS Module rule `sideEffects: true`
// (packages/next/src/build/webpack/config/blocks/css/index.ts).
import "../styles/direct.module.css";
import "../lib/chained";
import styles from "../styles/used.module.css";

export default function Home() {
  return <div className={styles.used}>CSS Module side effects</div>;
}
