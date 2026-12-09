const headerValue = (headers, name) => {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  return key ? headers[key] : null;
};

const firstValue = (headers, names) => {
  for (const name of names) {
    const value = headerValue(headers, name);
    if (value !== null && value !== undefined && value !== "") return String(value);
  }
  return null;
};

const numberPart = (value) => {
  if (value === null || value === undefined) return null;
  const match = String(value).match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const number = Number(match[0]);
  return Number.isFinite(number) ? number : null;
};

const integerPart = (value) => {
  const number = numberPart(value);
  return number === null ? null : Math.max(0, Math.floor(number));
};

export function parseRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined || value === "") return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.ceil(seconds * 1000));
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : null;
}

function parseReset(value, now) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    if (numeric > 1e12) return Math.max(now, Math.floor(numeric));
    if (numeric > 1e9) return Math.max(now, Math.floor(numeric * 1000));
    return now + Math.max(0, Math.ceil(numeric * 1000));
  }
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? Math.max(now, timestamp) : null;
}

export function parseRateHeaders(headers, now = Date.now()) {
  const limitValue = firstValue(headers, [
    "ratelimit-limit",
    "x-ratelimit-limit-requests",
    "x-ratelimit-limit",
  ]);
  const remainingValue = firstValue(headers, [
    "ratelimit-remaining",
    "x-ratelimit-remaining-requests",
    "x-ratelimit-remaining",
  ]);
  const resetValue = firstValue(headers, [
    "ratelimit-reset",
    "x-ratelimit-reset-requests",
    "x-ratelimit-reset",
  ]);

  if (limitValue === null && remainingValue === null && resetValue === null) return null;

  const windowMatch = limitValue?.match(/(?:^|;)\s*w=(\d+(?:\.\d+)?)/i);
  const windowSeconds = windowMatch ? Number(windowMatch[1]) : null;

  return {
    limit: integerPart(limitValue),
    remaining: integerPart(remainingValue),
    resetAt: parseReset(resetValue, now),
    windowMs: windowSeconds > 0 ? Math.ceil(windowSeconds * 1000) : null,
    observedAt: now,
  };
}

export function classifyError(status, body = "") {
  const text = String(body);
  if (![408, 425, 429, 500, 502, 503, 504].includes(status)) return "not_retryable";
  if (/router policy class|queue max_wait_ms|max_wait_ms limit reached/i.test(text)) {
    return "queue_timeout";
  }
  if (status === 503 || /service temporarily overloaded|temporarily overloaded|\boverloaded\b/i.test(text)) {
    return "overloaded";
  }
  if (status === 429 || /too many requests|rate.?limit/i.test(text)) return "rate_limit";
  if (status === 408 || status === 504) return "upstream_timeout";
  if (status === 500 || status === 502) return "transient_server";
  return "not_retryable";
}

export function isRetryableClassification(classification) {
  return classification !== "not_retryable";
}

export function queueWaitHint(body) {
  const text = String(body);
  const maxWait = text.match(/max_wait_ms\s*=\s*(\d+)/i);
  if (maxWait) return Number(maxWait[1]);
  const limit = text.match(/\blimit\s*=\s*(\d+)/i);
  return limit ? Number(limit[1]) : null;
}

export function retryDelay({
  classification,
  attempt,
  headers,
  body = "",
  now = Date.now(),
  config,
  random = Math.random,
}) {
  const retryAfter = parseRetryAfter(headerValue(headers, "retry-after"), now);
  const rate = parseRateHeaders(headers, now);
  const serverHintJitterMs = config.serverHintJitterMs ?? 250;

  if (retryAfter !== null) {
    return {
      delayMs: retryAfter + Math.floor(random() * (serverHintJitterMs + 1)),
      reason: "retry-after",
    };
  }

  if (classification === "rate_limit" && rate?.resetAt !== null && rate?.resetAt !== undefined) {
    return {
      delayMs: Math.max(0, rate.resetAt - now) + Math.floor(random() * (serverHintJitterMs + 1)),
      reason: "rate-reset",
    };
  }

  const baseByClassification = {
    rate_limit: config.rateBackoffMs,
    queue_timeout: queueWaitHint(body) ?? config.queueBackoffMs,
    overloaded: config.overloadBackoffMs,
    upstream_timeout: config.transientBackoffMs,
    transient_server: config.transientBackoffMs,
    network: config.transientBackoffMs,
  };
  const base = baseByClassification[classification] ?? config.transientBackoffMs;
  const exponential = Math.min(config.maxBackoffMs, base * 2 ** Math.max(0, attempt - 1));
  const delayMs = Math.min(
    config.maxBackoffMs,
    Math.floor(exponential / 2 + random() * (exponential / 2 + 1)),
  );
  return { delayMs, reason: "adaptive-backoff" };
}

export function abortError() {
  return new DOMException("The operation was aborted", "AbortError");
}

export function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal.reason ?? abortError());
    };
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
