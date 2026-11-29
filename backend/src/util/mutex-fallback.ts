/*
This function is necessary to make sure that a default isn't generated multiple times at the same time.
Doing that will cause errors.

An example is the jwt secret value, its value is requested around 3 times at the same time while starting.
So when the program was started for the first time, each request returned a different secret.

This function will try and see if its first function returns a value, if it does, it will return that value.
(A Failure object will be seen as a value, only null and undefined are counted as non-values)
If not it will execute a fallback function, which usually is a function that populates a default value.

The fallback is shared by everyone who missed the same key. A failed fallback is retried once for the
whole group, never once per waiter, and its final result (including a Failure) is shared as well.
The whole operation is bounded by a timeout so a hung fallback cannot keep the key occupied forever.
*/

import { Fail, FT, IsFailure } from 'picsur-shared/dist/types/failable';

const fallBackMap = new Map<string, Promise<unknown>>();

const DEFAULT_TIMEOUT_MS = 30 * 1000;
const DEFAULT_RETRIES = 1;

export interface MutexFallBackOptions {
  timeout?: number;
  timeoutMs?: number;
  retries?: number;
}

class FallbackTimeoutError extends Error {}

function withTimeout<O>(
  promise: Promise<O>,
  timeoutMs: number,
  key: string,
): Promise<O> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;

  return new Promise<O>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new FallbackTimeoutError(`Fallback for "${key}" timed out`));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function runFallback<O>(
  key: string,
  fallBackFunc: () => Promise<O>,
  retries: number,
  timeoutMs: number,
): Promise<O> {
  const deadline =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Date.now() + timeoutMs
      : Infinity;

  let lastFailure: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return Fail(FT.Internal, `Fallback for "${key}" timed out`) as O;
    }

    try {
      const result = await withTimeout(
        Promise.resolve(fallBackFunc()),
        remaining,
        key,
      );

      if (result === null || result === undefined) {
        lastFailure = Fail(
          FT.Internal,
          `Fallback for "${key}" did not produce a value`,
        );
      } else if (IsFailure(result)) {
        lastFailure = result;
      } else {
        return result;
      }
    } catch (error) {
      if (error instanceof FallbackTimeoutError) {
        return Fail(FT.Internal, error.message) as O;
      }

      lastFailure = error;
    }
  }

  if (IsFailure(lastFailure)) return lastFailure as O;
  if (lastFailure instanceof Error) throw lastFailure;

  throw Fail(FT.Internal, `Fallback for "${key}" failed`, lastFailure);
}

export async function MutexFallBack<
  MF extends () => Promise<O | null | undefined>,
  FF extends () => Promise<O>,
  O,
>(
  key: string,
  mainFunc: MF,
  fallBackFunc: FF,
  options: MutexFallBackOptions = {},
): Promise<O> {
  const existing = await mainFunc();
  if (existing !== undefined && existing !== null) return existing;

  let fallBackPromise = fallBackMap.get(key) as Promise<O> | undefined;

  if (fallBackPromise === undefined) {
    const timeoutMs =
      options.timeoutMs ?? options.timeout ?? DEFAULT_TIMEOUT_MS;
    const retries = Math.max(0, Math.floor(options.retries ?? DEFAULT_RETRIES));

    fallBackPromise = runFallback(key, fallBackFunc, retries, timeoutMs);

    fallBackMap.set(key, fallBackPromise);

    // Only clear our own entry. A completed operation may already have been
    // replaced by a newer one for the same key.
    const operation = fallBackPromise;
    const clear = () => {
      if (fallBackMap.get(key) === operation) fallBackMap.delete(key);
    };
    void operation.then(clear, clear);
  }

  return await fallBackPromise;
}
