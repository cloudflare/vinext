// Turbopack checks a production build from each page's client module, which
// doesn't reach the client runtime that loads this file, so `next build`
// accepts this import. Its dev server traverses from the page's chunk-group
// entries, the client runtime among them, and rejects it.
import "./styles/global.css";
