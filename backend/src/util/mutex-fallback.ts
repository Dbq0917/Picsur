/*
This function is necessary to make sure that a default isn't generated multiple times at the same time.
Doing that will cause errors.

An example is the jwt secret value, it's value is requested around 3 times at the same time while starting.
So when the program was started for the first time, each request returned a different secret.

This function will try and see if its first function returns a value, if it does, it will return that value.
(A Failure object will be seen as a value, only null and undefined are counted as non-values)
If not it will execute a fallback function, which usually is a function that populates a default value.

Concurrency rules:
- While a fallback is running for a key, every other call for that key waits on the very same
  promise and receives its exact outcome. A failure (a Failure result or a thrown error) is
  shared as-is with every waiter, never swallowed and never returned as a success.
- The key is released as soon as the shared fallback settles. Waiting callers do not retry
  themselves, so a single failing run triggers at most one retry, started by a later call.
- A fallback that never settles can not hold the key forever: the entry is forcefully removed
  after LOCK_TTL_MS, allowing later calls a fresh attempt instead of hanging indefinitely.
*/

// Upper bound on how long a single fallback may hold its key.
// A stuck fallback (e.g. a conversion that never returns) must not block that key forever.
const LOCK_TTL_MS = 60_000;

interface FallbackEntry<O> {
  promise: Promise<O>;
  ttlTimer: NodeJS.Timeout;
}

const fallBackMap: Record<string, FallbackEntry<unknown>> = {};

export async function MutexFallBack<
  MF extends () => Promise<O | null | undefined>,
  FF extends () => Promise<O>,
  O,
>(key: string, mainFunc: MF, fallBackFunc: FF): Promise<O> {
  const try_it = await mainFunc();
  if (try_it !== undefined && try_it !== null) return try_it;

  // A fallback is already running: wait on that exact promise and share its outcome.
  const running = fallBackMap[key] as FallbackEntry<O> | undefined;
  if (running !== undefined) {
    return running.promise;
  }

  // No fallback is running, start one
  const entry = startFallback(key, fallBackFunc);
  fallBackMap[key] = entry as FallbackEntry<unknown>;

  return entry.promise;
}

function startFallback<O>(
  key: string,
  fallBackFunc: () => Promise<O>,
): FallbackEntry<O> {
  // Released when the fallback settles, or forcefully after the TTL when it is stuck.
  const ttlTimer = setTimeout(() => {
    if (fallBackMap[key] === entry) {
      delete fallBackMap[key];
    }
  }, LOCK_TTL_MS);

  const entry: FallbackEntry<O> = {
    // Promise.resolve().then() ensures a synchronous throw inside fallBackFunc becomes
    // a rejected shared promise instead of escaping the mutex setup.
    promise: Promise.resolve()
      .then(() => fallBackFunc())
      .finally(() => {
        clearTimeout(ttlTimer);
        // Identity check: a TTL-evicted entry must not delete a newer entry for this key.
        if (fallBackMap[key] === entry) {
          delete fallBackMap[key];
        }
      }),
    ttlTimer,
  };

  // The shared promise may reject before callers have attached their own awaits.
  // A no-op handler keeps that rejection observed without changing what waiters receive.
  entry.promise.catch(() => {});

  return entry;
}
