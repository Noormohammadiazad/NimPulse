# Changelog

## 1.0.0 - 2026-12-08

NimPulse is intentionally pinned at **1.0.0**. Later changes, including substantial changes, are documented here without incrementing the version number.

- Adaptive NVIDIA rate control with measured lower and upper bounds.
- `backoff-only` mode when even one request per minute still receives `429`.
- Congestion, router queue, transient network, and local connection recovery.
- Per-request latency telemetry for local waits, upstream TTFB, and streaming.
- macOS, Linux, and Windows service installation and health recovery.
- JSONC-preserving OpenCode integration scoped only to the `nvidia` provider.
- Cross-platform CLI and OpenCode V2 recovery plugin.
- Single-root rolling Git history with owner identity enforcement.
- Local verification and rolling-history checks without a hosted CI or deployment requirement.
- Local integration verification for repeated force-with-lease pushes.
- Node.js 26 LTS verification and zero known dependency vulnerabilities.

### 2026-12-12 maintenance

- Reduced diagnostic event-recording overhead with bounded, amortized queues; the local hot-path benchmark improved 3.08×.
- Replaced full-array adaptive timestamp filtering with active-window indexes and amortized compaction.
- Added coverage that recent diagnostics stay bounded and retain chronological order after compaction.
- Fixed quota-reset waiting, queue/overload classification, malformed persisted counters, and unsupported service-action reporting.
- Bounded plugin session tracking and coalesced healthy checks; skipped redundant OpenCode config writes.
- Added safe runtime configuration validation and prevented upstream URL details from appearing in status output.
