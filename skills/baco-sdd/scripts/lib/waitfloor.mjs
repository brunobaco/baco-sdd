// The shortest blocking wait a conductor may ask for. A `--max` of a few seconds turns one wait into
// a loop of calls (a measured delivery made 25 `ci-wait` calls of 10 s in 6 minutes, each one a
// response that re-reads the whole conversation). CI and calls to another AI tool take minutes, so
// anything below the floor is raised to the default wait (9 minutes) and the output says so.
// 120 s is the shortest wait that still cannot become a loop: a CI of ten minutes costs at most
// five calls even at the floor, and nobody needs less than that to see a run end.
// `BACO_MIN_WAIT_SECONDS` (a whole number, 0 turns the floor off) is for the engine's own tests.
export const MIN_WAIT_SECONDS = 120;

export function waitFloor(env = process.env) {
  const v = env?.BACO_MIN_WAIT_SECONDS;
  return typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : MIN_WAIT_SECONDS;
}

// { max, raisedFrom }: `raisedFrom` is the value asked for when it was below the floor, else null.
export function raiseWait(asked, fallback, env = process.env) {
  const floor = waitFloor(env);
  return asked < floor ? { max: fallback, raisedFrom: asked } : { max: asked, raisedFrom: null };
}
