// Never renders its children, so nothing below it, nor its stylesheets,
// reaches the page.
export default function HLayout() {
  return (
    <p id="h" className="h-target">
      Hello H
    </p>
  );
}
