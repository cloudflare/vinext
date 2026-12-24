import s1 from "../styles/dir1/style01.module.css";
import s2 from "../styles/dir2/style01.module.css";
import s3 from "../styles/dir3/style01.module.css";
import root from "../styles/root/style01.module.css";

export default function Page() {
  return (
    <div>
      <p id="dir1-file01" className={s1.text}>
        dir1 file01
      </p>
      <p id="dir2-file01" className={s2.text}>
        dir2 file01
      </p>
      <p id="dir3-file01" className={s3.tsText}>
        dir3 file01
      </p>
      <p id="root-file01" className={root.rootText}>
        root file01
      </p>
    </div>
  );
}
