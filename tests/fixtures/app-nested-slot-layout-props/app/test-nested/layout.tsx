import type { ReactNode } from "react";

export default function Layout({ children, sidebar }: { children: ReactNode; sidebar: ReactNode }) {
  return (
    <div>
      <div>test-nested layout</div>
      <div>
        <div>@sidebar slot:</div>
        {sidebar}
      </div>
      <div>
        <div>children slot:</div>
        {children}
      </div>
    </div>
  );
}
