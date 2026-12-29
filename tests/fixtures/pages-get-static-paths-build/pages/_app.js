// A custom _app that inherits App.getInitialProps. Next.js treats it like
// the default App, so its pages are still prerendered (build/utils.ts
// hasCustomGetInitialProps compares getInitialProps with origGetInitialProps).
import App from "next/app";

export default class MyApp extends App {}
