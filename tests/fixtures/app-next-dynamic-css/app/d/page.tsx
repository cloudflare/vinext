import "./d.css";

// A static route /a links to: prefetching it must not apply d.css to /a.
export default function DPage() {
  return <p id="d">Hello D</p>;
}
