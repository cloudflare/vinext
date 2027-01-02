// A side-effect re-export loads the stylesheet like a side-effect import.
export {} from "../styles/global.css";

export default function Home() {
  return <div className="red-text">This text should be red.</div>;
}
