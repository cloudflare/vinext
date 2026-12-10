export function createDevRouteRescan(scan: () => Promise<void>): () => Promise<void> {
  let running = false;
  let trailing: Promise<void> | undefined;
  let startTrailing: (() => void) | undefined;

  async function run() {
    running = true;
    try {
      await scan();
    } finally {
      running = false;
      startTrailing?.();
    }
  }

  return () => {
    if (!running) return run();
    return (trailing ??= new Promise<void>((resolve) => {
      startTrailing = () => {
        trailing = undefined;
        startTrailing = undefined;
        resolve(run());
      };
    }));
  };
}
