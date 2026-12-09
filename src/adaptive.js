import { parseRateHeaders, parseRetryAfter } from "./policy.js";

const finite = (value, fallback = null) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const positive = (value, fallback = null) => {
  const number = finite(value, null);
  return number !== null && number > 0 ? number : fallback;
};

function pruneTimestamps(values, start, cutoff) {
  while (start < values.length && values[start] <= cutoff) start += 1;
  if (start > 64 && start * 2 >= values.length) {
    values.splice(0, start);
    return 0;
  }
  return start;
}

export class AdaptiveRateController {
  constructor(config, saved = {}) {
    this.config = config;
    const compatible = saved.state?.algorithmVersion === 3;
    const previous = compatible ? saved.state : {};
    const allowedSources = new Set(["unmeasured", "provider-headers", "observed-429", "backoff-only"]);
    this.state = {
      algorithmVersion: 3,
      source: allowedSources.has(previous.source) ? previous.source : "unmeasured",
      target: positive(previous.target),
      limit: positive(previous.limit),
      windowMs: positive(previous.windowMs, config.windowMs),
      windowSource: typeof previous.windowSource === "string" ? previous.windowSource : "default",
      lowerBound: positive(previous.lowerBound),
      upperBound: positive(previous.upperBound),
      upperConfirmations: Math.max(0, finite(previous.upperConfirmations, 0)),
      lastRateLimitAt: finite(previous.lastRateLimitAt),
      floorObservations: Math.max(0, finite(previous.floorObservations, 0)),
      stableSince: finite(previous.stableSince, Date.now()),
      successStreak: 0,
    };
    const restoredConcurrency = compatible ? finite(saved.concurrency, config.initialConcurrency) : config.initialConcurrency;
    this.concurrency = Math.max(1, Math.min(config.maxConcurrency, Math.floor(restoredConcurrency)));
    this.quota = compatible && saved.quota && typeof saved.quota === "object" ? {
      limit: positive(saved.quota.limit),
      remaining: finite(saved.quota.remaining),
      resetAt: finite(saved.quota.resetAt),
      windowMs: positive(saved.quota.windowMs),
      observedAt: finite(saved.quota.observedAt),
    } : null;
    const restoredNotBefore = compatible ? finite(saved.notBefore) : null;
    const legacyResetThrottle = previous.algorithmVersion === 3 &&
      this.quota?.remaining > 0 &&
      this.quota.resetAt !== null &&
      restoredNotBefore !== null &&
      restoredNotBefore <= this.quota.resetAt;
    this.notBefore = legacyResetThrottle ? null : restoredNotBefore;
    this.lastReservedAttemptAt = compatible ? finite(saved.lastReservedAttemptAt) : null;
    this.attempts = [];
    this.attemptsStart = 0;
    this.successes = [];
    this.successesStart = 0;
  }

  prune(now) {
    const windowMs = Math.max(this.config.windowMs, this.state.windowMs ?? 0);
    const cutoff = now - windowMs;
    this.attemptsStart = pruneTimestamps(this.attempts, this.attemptsStart, cutoff);
    this.successesStart = pruneTimestamps(this.successes, this.successesStart, cutoff);
    if (this.quota?.resetAt !== null && this.quota?.resetAt !== undefined && this.quota.resetAt <= now) {
      this.quota = { ...this.quota, remaining: null, resetAt: null };
    }
  }

  reserveAttempt(now = Date.now()) {
    this.prune(now);
    const target = this.state.target;
    const intervalMs = target > 0 ? this.state.windowMs / target : 0;
    const previous = this.lastReservedAttemptAt ?? this.attempts[this.attempts.length - 1] ?? 0;
    let reservedAt = previous > 0 ? Math.max(now, previous + intervalMs) : now;

    if (this.notBefore !== null) reservedAt = Math.max(reservedAt, this.notBefore);
    if (this.quota?.remaining === 0 && this.quota.resetAt > now) {
      reservedAt = Math.max(reservedAt, this.quota.resetAt);
    }

    this.lastReservedAttemptAt = reservedAt;
    return { delayMs: Math.max(0, Math.ceil(reservedAt - now)), reservedAt };
  }

  nextDelay(now = Date.now()) {
    return this.reserveAttempt(now).delayMs;
  }

  noteAttempt(now = Date.now()) {
    this.prune(now);
    const timestamp = Math.max(now, this.attempts.at(-1) ?? now);
    this.attempts.push(timestamp);
    this.lastReservedAttemptAt = Math.max(this.lastReservedAttemptAt ?? 0, timestamp);
    if (this.quota?.remaining > 0) this.quota.remaining -= 1;
  }

  observeHeaders(headers, now = Date.now(), observedAt = now) {
    const observed = parseRateHeaders(headers, now);
    if (!observed) return null;
    observed.observedAt = observedAt;

    const quota = { ...this.quota };
    for (const [key, value] of Object.entries(observed)) {
      if (value === null || value === undefined) continue;
      if (key === "remaining" && quota.remaining !== null && quota.remaining !== undefined) {
        quota.remaining = Math.min(quota.remaining, value);
      } else {
        quota[key] = value;
      }
    }
    this.quota = quota;
    if (observed.limit > 0) {
      this.state = {
        ...this.state,
        source: "provider-headers",
        target: observed.limit,
        limit: observed.limit,
        windowMs: observed.windowMs ?? this.state.windowMs,
        windowSource: observed.windowMs ? "provider-headers" : this.state.windowSource,
        lowerBound: null,
        upperBound: null,
      };
    }
    return observed;
  }

  noteRateLimit(headersOrNow = null, now = Date.now()) {
    const headers = typeof headersOrNow === "number" ? null : headersOrNow;
    if (typeof headersOrNow === "number") now = headersOrNow;
    this.prune(now);
    if (headers) {
      const retryAfterMs = parseRetryAfter(headers.get("retry-after"), now);
      if (retryAfterMs !== null) this.notBefore = Math.max(this.notBefore ?? 0, now + retryAfterMs);
    }
    this.state.stableSince = now;
    this.state.successStreak = 0;
    this.successes = [];
    this.successesStart = 0;
    if (this.quota) this.quota.remaining = 0;

    if (this.state.source === "provider-headers") {
      this.concurrency = Math.max(1, Math.floor(this.concurrency / 2));
      this.state.lastRateLimitAt = now;
      return;
    }

    if (this.state.source === "backoff-only") {
      this.state.lastRateLimitAt = now;
      this.state.floorObservations += 1;
      return;
    }

    const observedUpper = Math.max(1, this.attempts.length - this.attemptsStart);
    const previousUpper = this.state.upperBound;
    this.state.upperBound = previousUpper === null
      ? observedUpper
      : Math.min(previousUpper, observedUpper);
    this.state.upperConfirmations = previousUpper === this.state.upperBound
      ? (this.state.upperConfirmations ?? 0) + 1
      : 1;
    this.state.lastRateLimitAt = now;

    this.state.source = "observed-429";
    this.state.limit = null;
    this.state.windowSource = "local-observation";

    if (observedUpper <= 1 || this.state.target === 1) {
      // The provider still rejects traffic at the slowest useful local rate.
      // A 60-second cap cannot help in this situation; it only adds latency.
      this.state.source = "backoff-only";
      this.state.target = null;
      this.state.lowerBound = null;
      this.state.upperBound = null;
      this.state.upperConfirmations = 0;
      this.state.floorObservations += 1;
      this.state.windowSource = "provider-floor";
      return;
    }

    if (this.state.lowerBound !== null && this.state.lowerBound >= this.state.upperBound) {
      this.state.lowerBound = null;
    }
    if (this.state.target !== null && this.state.target >= this.state.upperBound) {
      this.state.target = Math.max(1, this.state.upperBound - 1);
    }

    // One 429 can be a shared-window anomaly. Backoff handles it without
    // creating a persistent throttle; repeated evidence establishes a rate.
    if (this.state.upperConfirmations < 2) return;

    this.concurrency = Math.max(1, Math.floor(this.concurrency / 2));
    if (this.state.lowerBound !== null) {
      const gap = this.state.upperBound - this.state.lowerBound;
      this.state.target = gap <= 1
        ? this.state.lowerBound
        : Math.floor((this.state.lowerBound + this.state.upperBound) / 2);
    } else {
      this.state.target = Math.max(1, this.state.upperBound - 1);
    }
  }

  noteSuccess(hasDemand, now = Date.now()) {
    this.prune(now);
    const timestamp = Math.max(now, this.successes.at(-1) ?? now);
    this.successes.push(timestamp);
    this.state.successStreak += 1;

    const stableLongEnough = timestamp - this.state.stableSince >= this.config.probeAfterStableMs;
    const enoughSuccesses = this.state.successStreak >= this.config.minSuccessesBeforeProbe;

    if (this.state.source === "backoff-only") {
      const cooldownMs = Math.max(
        this.config.probeAfterStableMs,
        this.config.revalidateAfterMs ?? 600000,
      );
      if (hasDemand && now - this.state.stableSince >= cooldownMs && enoughSuccesses) {
        this.state.source = "unmeasured";
        this.state.target = null;
        this.state.stableSince = now;
        this.state.successStreak = 0;
        this.successes = [];
        this.successesStart = 0;
        this.concurrency = Math.min(this.config.maxConcurrency, this.concurrency + 1);
        return true;
      }
      return false;
    }

    if (this.state.source === "provider-headers") {
      if (hasDemand && this.concurrency < this.config.maxConcurrency && stableLongEnough && enoughSuccesses) {
        this.concurrency += 1;
        this.state.stableSince = now;
        this.state.successStreak = 0;
        return true;
      }
      return false;
    }

    const current = Math.max(1, this.state.target ?? 1);
    if (
      this.state.source !== "observed-429" ||
      this.state.target === null ||
      !hasDemand ||
      !stableLongEnough ||
      !enoughSuccesses ||
      this.successes.length - this.successesStart < current
    ) {
      return false;
    }

    const revalidatingUpper = this.state.upperBound === current;
    this.state.lowerBound = Math.max(this.state.lowerBound ?? 0, current);
    let next = current;

    if (revalidatingUpper) {
      // A previously observed 429 was not a permanent account limit. Clear
      // the stale upper bound and continue learning from the new evidence.
      this.state.upperBound = null;
      this.state.upperConfirmations = 0;
    } else if (this.state.upperBound === null) {
      next = current + 1;
    } else if (this.state.upperBound - this.state.lowerBound > 1) {
      next = Math.floor((this.state.lowerBound + this.state.upperBound) / 2);
    } else {
      const revalidateAfterMs = this.config.revalidateAfterMs ?? 600000;
      const lastRateLimitAt = this.state.lastRateLimitAt ?? 0;
      if (now - lastRateLimitAt >= revalidateAfterMs) next = current + 1;
    }

    const changed = next !== current;
    this.state.target = next;
    this.state.stableSince = now;
    this.state.successStreak = 0;
    if (changed) {
      this.concurrency = Math.min(this.config.maxConcurrency, this.concurrency + 1);
    }
    return changed;
  }

  snapshot(now = Date.now()) {
    this.prune(now);
    const bounded = this.state.lowerBound !== null && this.state.upperBound !== null;
    const boundary = this.state.source === "provider-headers"
      ? "provider-reported"
      : this.state.source === "backoff-only"
        ? "backoff-only"
        : bounded && this.state.upperBound - this.state.lowerBound <= 1 && this.state.upperConfirmations >= 2
        ? "observed-boundary"
        : this.state.source === "observed-429"
          ? "learning"
          : "unmeasured";

    return {
      rate: { ...this.state, boundary },
      concurrency: this.concurrency,
      quota: this.quota,
      attemptsLastWindow: this.attempts.length - this.attemptsStart,
      successesLastWindow: this.successes.length - this.successesStart,
      minimumIntervalMs: this.state.target > 0 ? this.state.windowMs / this.state.target : 0,
    };
  }
}

export class ConcurrencyGate {
  constructor(controller, maxQueue) {
    this.controller = controller;
    this.maxQueue = maxQueue;
    this.active = 0;
    this.queue = [];
  }

  get waiting() {
    return this.queue.length;
  }

  async acquire(signal) {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    if (this.active < this.controller.concurrency) {
      this.active += 1;
      return this.releaseFunction();
    }
    if (this.queue.length >= this.maxQueue) {
      const error = new Error("The local gateway queue is full");
      error.code = "QUEUE_FULL";
      throw error;
    }

    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, onAbort: null };
      entry.onAbort = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) this.queue.splice(index, 1);
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        this.drain();
      };
      this.queue.push(entry);
      signal?.addEventListener("abort", entry.onAbort, { once: true });
    });
  }

  releaseFunction() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.drain();
    };
  }

  drain() {
    while (this.active < this.controller.concurrency && this.queue.length > 0) {
      const entry = this.queue.shift();
      entry.signal?.removeEventListener("abort", entry.onAbort);
      if (entry.signal?.aborted) {
        entry.reject(entry.signal.reason ?? new DOMException("Aborted", "AbortError"));
        continue;
      }
      this.active += 1;
      entry.resolve(this.releaseFunction());
    }
  }
}
