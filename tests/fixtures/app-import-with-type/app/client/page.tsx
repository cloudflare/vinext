import { DepView } from "./dep-view";
import { TextView } from "./text-view";
import { WorkerView } from "./worker-view";

export default function Page() {
  return (
    <>
      <TextView />
      <DepView />
      <WorkerView />
    </>
  );
}
