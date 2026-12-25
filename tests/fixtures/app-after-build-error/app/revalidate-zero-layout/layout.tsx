// `revalidate = 0` in a layout leaves every page below it dynamic. Next.js'
// createComponentTree throws DynamicServerError for it during the build's
// prerender, before any component renders.
export const revalidate = 0;

export default function Layout({ children }: { children: React.ReactNode }) {
  return <section>{children}</section>;
}
