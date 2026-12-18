import Link from "next/link";
import { Segments } from "./segments";

export default function Layout({
  children,
  modal,
  side,
}: {
  children: React.ReactNode;
  modal: React.ReactNode;
  side: React.ReactNode;
}) {
  return (
    <section>
      <Link href="/parallel-slot-segments/foo/1" id="to-intercepted">
        Intercepted
      </Link>
      <Link href="/parallel-slot-segments/onlyside" id="to-onlyside">
        Only side
      </Link>
      <Link href="/parallel-slot-segments/grp" id="to-grp">
        Group
      </Link>
      <Link href="/parallel-slot-segments/childonly" id="to-childonly">
        Children only
      </Link>
      <Segments name="layout" parallelRouteKey="children" />
      <Segments name="layout" parallelRouteKey="modal" />
      <Segments name="layout" parallelRouteKey="side" />
      {children}
      {modal}
      {side}
    </section>
  );
}
