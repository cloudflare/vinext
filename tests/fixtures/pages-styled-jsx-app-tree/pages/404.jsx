import PrepassStyled from "../components/prepass-styled.jsx";

export default function NotFound({ prepass }) {
  return (
    <div>
      {prepass ? <PrepassStyled /> : null}
      <h1>app tree not found</h1>
    </div>
  );
}
