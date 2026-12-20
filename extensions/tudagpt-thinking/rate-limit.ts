import { performance } from "node:perf_hooks";

export const TUDAGPT_REQUESTS_PER_MINUTE = 60;
export const TUDAGPT_RATE_WINDOW_MS = 60_000;

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

function waitForQueue(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return previous;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    previous.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

function waitForSlot(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    let timeout: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timeout);
      reject(abortReason(signal!));
    };
    timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class SlidingWindowRateLimiter {
  timestamps: number[] = [];
  queue: Promise<void> = Promise.resolve();
  limit: number;
  windowMs: number;

  constructor(limit = TUDAGPT_REQUESTS_PER_MINUTE, windowMs = TUDAGPT_RATE_WINDOW_MS) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    if (!Number.isFinite(windowMs) || windowMs <= 0) throw new RangeError("windowMs must be positive");
    this.limit = limit;
    this.windowMs = windowMs;
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => { release = resolve; });
    return (async () => {
      try {
        await waitForQueue(previous, signal);
        for (;;) {
          signal?.throwIfAborted();
          const now = performance.now();
          while (this.timestamps.length > 0 && now - this.timestamps[0] >= this.windowMs) {
            this.timestamps.shift();
          }
          if (this.timestamps.length < this.limit) {
            this.timestamps.push(now);
            return;
          }
          await waitForSlot(this.windowMs - (now - this.timestamps[0]), signal);
        }
      } finally {
        release();
      }
    })();
  }
}
