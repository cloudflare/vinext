import type { ReactNode } from "react";
import ClientNestedLayout from "./client-layout";

export default function ReportWebVitalsLayout({ children }: { children: ReactNode }) {
  return <ClientNestedLayout>{children}</ClientNestedLayout>;
}
