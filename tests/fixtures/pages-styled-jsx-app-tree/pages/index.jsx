import PrepassStyled from "../components/prepass-styled.jsx";

export default function Page({ prepass }) {
  return (
    <div>
      {prepass ? <PrepassStyled /> : null}
      <p>styled-jsx app tree</p>
    </div>
  );
}
