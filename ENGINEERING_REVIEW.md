# NimPulse Engineering Review

## Outcome

The project was reviewed for correctness, concurrency safety, latency, cross-platform installation, JSONC preservation, service recovery, Git history integrity, and release verification. The current implementation is the best measured state from the available evidence, not a claim of universal optimality.

Version remains pinned at **1.0.0**.

## Benchmark results

### Node.js runtime

The complete test suite was run three times per runtime and the median was used.

| Runtime | Median |
| --- | ---: |
| Node.js 22 | 1683 ms |
| Node.js 26 LTS | 1711 ms |

The difference is approximately 1.6% and is not operationally significant. Node.js 26 LTS is retained for support and currency, not for a performance claim.

### Local telemetry event recording

On Node.js 26.14, `Store.record` was measured with a 5,000-event warm-up followed by five runs of 50,000 events. The timed section covers synchronous event creation and bounded-queue updates; it excludes asynchronous disk writes.

| State | Median for 50,000 events | Throughput |
| --- | ---: | ---: |
| Before optimization | 64.21 ms | 778,683 events/s |
| After optimization | 20.86 ms | 2,396,568 events/s |

This is a **3.08× increase** in the local event-recording hot path. It does not imply faster NVIDIA inference or lower model latency.

### Adaptive rolling-window bookkeeping

On Node.js 26.14, 10,000 synthetic `noteAttempt` calls with a 1,000,000,000 ms window were measured in nine timed runs after a 5,000-call warm-up. The current median was **0.37 ms**, compared with the earlier filter-based implementation's median of **420.53 ms** for the same call count. This isolates timestamp bookkeeping; it does not measure request latency or provider inference.

### Gateway telemetry after the fixes

A real completed request after restarting the updated service reported:

- Local rate wait: **1 ms**
- Upstream TTFB: **28,003 ms**
- Streaming: **48,632 ms**
- Total duration: **76,642 ms**

The remaining dominant latency is upstream provider work, not local gateway overhead.

## Core fixes

- Atomic upstream slot reservation prevents concurrent requests from bypassing learned pacing.
- Provider `Retry-After` and quota reset windows are shared across independent requests.
- Positive provider quota no longer creates a false wait until the reset timestamp; persisted legacy reset throttles are discarded when quota remains.
- Queue and overload errors are classified before the generic `429` case, and explicit `max_wait_ms` is parsed independently of unrelated `limit` values.
- Rate metadata preserves omitted fields and reconciles remaining quota conservatively.
- Deadlines now cover body upload, queue admission, upstream headers, and error-body reads.
- Responses accepted with a 2xx status are marked committed and can never trigger another generation attempt because of a local bookkeeping failure.
- Request admission now precedes body buffering, limiting concurrent body memory use and rejecting oversized declared bodies early.
- Connection-nominated and standard hop-by-hop headers are removed in both directions.
- Permanent client errors containing retry keywords are no longer retried solely because of body text.
- Restored state is type/range validated instead of allowing malformed concurrency or quota values to block admission.
- Diagnostic persistence uses bounded, batched event writes and point-in-time snapshots.
- Adaptive timestamp pruning uses amortized compaction and active-window counts; persisted diagnostic counters are range-checked before reuse.
- Shutdown performs a final best-effort flush even after persistence failures.

## Configuration and service fixes

- Plugin-array edits preserve unrelated entries, comments, and ordering instead of replacing the whole array.
- OpenCode configuration updates use a lock, preserve symlinks, retain the document EOL convention, and restore previous NVIDIA settings independently on uninstall.
- Recovery has bounded child-process and service-manager execution time.
- Active services receive a health grace period before being restarted.
- Service definitions are checked for ownership before modification or removal.
- Linux and Windows installations restart active definitions when their executable path changes.
- Service-manager stop and disable failures are surfaced instead of being silently accepted.
- Unsupported service stop/uninstall actions now return an error instead of a success message.
- Repeated OpenCode installation skips unchanged writes and does not create redundant backups; missing config is a safe no-op for uninstall.
- Plugin health checks coalesce concurrent requests and briefly cache healthy responses; remembered local sessions expire and have a fixed size bound.
- Runtime config rejects non-loopback listeners and unsafe upstream URLs; status output reveals only the upstream host.
- Doctor checks both timeout budgets, current plugin ownership, and whether the native service manager has the service loaded.
- Node interpreter selection validates existence, executability, and Node.js >=22.

## Git and repository fixes

- Push uses the exact verified object ID: `<verified-sha>:refs/heads/main`.
- `main` must be checked out before rotation and is revalidated immediately before pushing.
- History cleanup runs in `finally`, including verification failure or lease refusal.
- No hosted CI is required. Verification and packaging run locally so users can choose only the components they want.
- Backup-ref cleanup is restricted to actual backup namespaces rather than arbitrary names containing "backup".
- Push integration covers initial creation, amended history, and a push from `feature/test`; the remote remains one root commit.
- Local push integration is included in verification; there is no required GitHub Actions workflow.
- Verification and push Git commands explicitly bind the repository worktree, so a moved project does not depend on a stale `core.worktree` path.

## Verification status

- `npm run verify`: passed
- Unit and integration tests: 57; push integration: three scenarios
- `npm run doctor`: all checks passed, including native service-manager state
- `npm audit --omit=dev`: 0 vulnerabilities
- npm pack dry run: 43 files
- Version: **1.0.0**, intentionally unchanged

## Limits

- Windows and Linux service definitions have unit/integration coverage, but their native service managers were not executed on physical machines in this environment.
- A request body can be as large as 64 MiB, and the active concurrency limit is four. Concurrent large uploads can still create substantial memory pressure because buffered bodies are retained for retries; reducing that ceiling would change accepted request sizes or throughput and needs a workload-based decision.
- Provider queueing, quota, and model prefill remain external constraints. NimPulse can measure and manage local waiting, but cannot create upstream capacity.
- The reviewed changes were published to `main` through the required single-root, force-with-lease workflow after local verification.
