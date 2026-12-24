declare module "tsc-cjs-use-client" {
  export function TscCjsClient(props: { label: string }): import("react").ReactNode;
  export function sendTscCjsEvent(): void;
  export function TypedCjsClient(): import("react").ReactNode;
  export function GetterReexportedCjsClient(): import("react").ReactNode;
}
