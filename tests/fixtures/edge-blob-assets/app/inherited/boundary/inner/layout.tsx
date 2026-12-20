import { notFound } from "next/navigation";
import type { ReactNode } from "react";

export default function InnerLayout(_props: { children: ReactNode }): ReactNode {
  notFound();
}
