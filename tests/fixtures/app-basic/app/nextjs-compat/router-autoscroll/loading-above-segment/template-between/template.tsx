// A template between the loading.tsx segment and the page: the ancestor
// loading boundary wraps this template, not the page.
export default function TemplateBetweenTemplate({ children }: { children: React.ReactNode }) {
  return <div id="template-between">{children}</div>;
}
