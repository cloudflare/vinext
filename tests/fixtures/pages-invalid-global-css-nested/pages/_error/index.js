// Not a page: the route scanner leaves out pages/_error/, so the Pages client
// entry never imports it and it is not part of the Pages client graph.
import "../../styles/global.css";

export default function Reserved() {
  return null;
}
