import sideEffect from "../side-effect-module";

const sideEffects = [...sideEffect("_error")];

export default function ErrorPage() {
  return (
    <div>
      {sideEffects.map((arg) => (
        <p key={arg} className="side-effect-calls">
          {arg}
        </p>
      ))}
    </div>
  );
}
