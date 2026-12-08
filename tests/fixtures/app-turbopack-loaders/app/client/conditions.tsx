"use client";

import test from "../file.cond.js";
import foreignTest from "loader-fixture-package/file.cond.js";

export default function ClientConditions() {
  return (
    <>
      <p id="client-conditions">{JSON.stringify(test)}</p>
      <p id="foreign-client-conditions">{JSON.stringify(foreignTest)}</p>
    </>
  );
}
