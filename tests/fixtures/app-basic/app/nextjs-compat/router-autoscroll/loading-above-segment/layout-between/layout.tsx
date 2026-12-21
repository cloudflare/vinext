// A layout between the loading.tsx segment and the page: the ancestor loading
// boundary wraps this layout, not the page.
export default function LayoutBetweenLayout({ children }: { children: React.ReactNode }) {
  return <div id="layout-between">{children}</div>;
}
