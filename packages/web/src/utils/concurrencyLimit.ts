/**
 * Runs async tasks with at most `limit` in flight; the rest wait in order.
 * A task that rejects (or throws) frees its slot like one that resolves, so
 * one failure never stalls the queue; its caller still gets the rejection.
 */
export function limitConcurrency(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  const max = Math.max(1, Math.floor(limit));
  const waiting: Array<() => void> = [];
  let running = 0;

  const next = () => {
    running -= 1;
    waiting.shift()?.();
  };

  return <T>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const start = () => {
        running += 1;
        let result: Promise<T>;
        try {
          result = Promise.resolve(task());
        } catch (error) {
          result = Promise.reject(error);
        }
        result.then(resolve, reject).finally(next);
      };
      if (running < max) start();
      else waiting.push(start);
    });
}
