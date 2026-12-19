// The page below inherits this runtime.
export const runtime = "edge";

export default function EdgeLayout({ children }: { children: React.ReactNode }) {
  return <section>{children}</section>;
}
