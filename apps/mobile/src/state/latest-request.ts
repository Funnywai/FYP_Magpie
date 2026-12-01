export interface LatestRequestGate {
  begin(): number;
  isCurrent(request: number): boolean;
  invalidate(): void;
}

/** One writer wins: a newer request or an unmount makes every older result stale. */
export function createLatestRequestGate(): LatestRequestGate {
  let current = 0;

  return {
    begin: () => {
      current += 1;
      return current;
    },
    isCurrent: (request) => request === current,
    invalidate: () => {
      current += 1;
    },
  };
}
