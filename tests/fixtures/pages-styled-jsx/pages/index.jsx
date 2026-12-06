import dynamic from "next/dynamic";
import { Suspense } from "react";
import PrecompiledButton from "../components/precompiled-button";
import Themed from "../components/themed";

// Loaded during the render, so its styles register after the shell.
const Late = dynamic(() => import("../components/late"));

export default function Page({ accent }) {
  return (
    <div>
      <style jsx>{`
        p {
          color: red;
        }
      `}</style>
      <p>static styles</p>
      <Themed color={accent} />
      <PrecompiledButton />
      <Suspense fallback={<span>loading</span>}>
        <Late />
      </Suspense>
    </div>
  );
}

export function getServerSideProps() {
  return { props: { accent: "green" } };
}
