import { SearchValue } from "../../search-value";

// A layout that reads the query outside Suspense, around a revalidated
// force-static page.
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <div>
      <SearchValue />
      {children}
    </div>
  );
}
