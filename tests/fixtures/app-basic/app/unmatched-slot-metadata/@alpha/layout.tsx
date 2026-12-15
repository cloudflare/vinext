import type { Metadata, Viewport } from "next";

export const metadata: Metadata = {
  title: "AlphaLayout",
  description: "alpha-slot-layout-description",
};

export const viewport: Viewport = { themeColor: "#a1a1a1" };

export default function AlphaSlotLayout({ children }: { children: React.ReactNode }) {
  return <div data-testid="alpha-slot-layout">{children}</div>;
}
