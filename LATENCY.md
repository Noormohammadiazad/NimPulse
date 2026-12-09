# NimPulse latency guide

Fast token generation does not necessarily mean a fast response. The visible delay is usually **time to first token (TTFT)** plus every subsequent model turn.

## Latency model

A coding-agent task often follows this sequence:

```text
user prompt
  → model call and TTFT
  → tool result
  → another model call and TTFT
  → another tool result
  → final model response
```

Total latency is approximately:

```text
Σ(queue/rate wait + prompt prefill + provider TTFT + reasoning + tool time + stream time)
```

Long conversations, large tool outputs, repeated snapshots, and subagent calls all increase this total.

## Measured provider-floor rule

NimPulse observed `429` responses even after the local controller had reduced traffic to one upstream request per minute. At that point, a 60-second artificial cap cannot improve acceptance; it only delays the next attempt.

In this situation NimPulse enters `backoff-only`:

- The artificial RPM target becomes `null`.
- Provider `Retry-After`, queue timing, and bounded exponential backoff still apply.
- Concurrency does not aggressively increase.
- Sustained successful traffic can return the controller to measurement mode.

This is not a claim that provider congestion is solved. It removes a local delay that was proven unhelpful.

## When to use subagents

Subagents are worthwhile only when each has a substantial, independent unit of work that would otherwise take significant wall-clock time, such as:

- Implementing separate modules with clear interfaces
- Editing independent files in a large refactor
- Running independent test suites or build jobs that do not all need new model turns

Avoid subagents for:

- Official-document lookups
- Version checks and small diagnostics
- Reading a few files
- Simple edits or one-page browser tasks
- Questions whose answer needs one or two direct fetches

A subagent has its own TTFT, planning turns, tool turns, and final response. Several small subagents can cost more total time than one direct request and can increase provider congestion.

## Faster tool selection

| Activity | Preferred path |
| --- | --- |
| Official documentation | Direct `webfetch` or parallel HTTP in Code Mode |
| Find a file or symbol | `glob`, `grep`, `read` |
| Versions and service status | One idempotent diagnostic script |
| Simple code changes | Direct targeted `edit` |
| Read one web page | One `execute` block: navigate, snapshot/evaluate, close |
| Independent system commands | Parallel tool calls when they do not depend on each other |
| Large independent implementation | A subagent only when the work amortizes its model overhead |

## Reducing TTFT in OpenCode

1. **Reduce model turns.** Batch related checks into one script instead of asking the model to choose each tiny command separately.
2. **Keep prompts bounded.** Avoid full tool catalogs, large snapshots, and unnecessary log dumps. Prompt prefill happens before visible output.
3. **Use effort deliberately.** Use a low-effort variant for straightforward retrieval and mechanical edits, high effort for real engineering, and maximum effort only when the problem justifies it.
4. **Start a fresh session for a new topic.** A very long conversation increases input prefill. Do not disable automatic compaction blindly; that can make prefill worse.
5. **Do not enable cache warming under a restrictive quota.** Warmup requests are still requests and can increase 429s.
6. **Route all applications using the same key through one gateway.** Otherwise local rate measurements cannot see account-wide demand.
7. **Use deterministic automation.** Scripts are faster and more reliable than an agent for repeated installations, health checks, and reports.
8. **Measure before tuning.** Use NimPulse telemetry rather than treating every pause as a rate-limit problem.

## Telemetry fields

Recent sanitized events in `/__gateway/status` include:

- `requestId`: correlates all stages of one request
- `rateWaitMs`: local adaptive-rate wait before an upstream attempt
- `totalWaitMs`: admission-to-attempt wait, including earlier retries and local queueing
- `upstreamTtfbMs`: upstream request start to response headers
- `streamMs`: response headers to stream completion
- `durationMs`: full request duration

These fields contain no prompts, completions, credentials, or request bodies.

## Hard limit

If NVIDIA is saturated or the account has a strict shared quota, local software cannot create capacity. The remaining options are a suitable paid/dedicated tier, a less congested compatible endpoint, or a different provider/model after testing quality and compatibility.
