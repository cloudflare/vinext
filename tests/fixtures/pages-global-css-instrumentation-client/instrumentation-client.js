// Turbopack checks a production build from each page's client module, which
// doesn't reach the client runtime that loads this file, so `next build`
// accepts this import.
import "./styles/global.css";
