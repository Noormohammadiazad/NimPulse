<p align="center">
  <img src="./assets/nimpulse-banner.svg" alt="NimPulse — The heartbeat of reliable inference" width="100%">
</p>

<p align="center">
  <a href="./VERSION"><img src="https://img.shields.io/badge/version-1.0.0-146cff" alt="Version 1.0.0"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-34b37a" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-3b83bd" alt="Node.js 22 or newer">
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-6c5ce7" alt="Cross platform">
</p>

# NimPulse

**The heartbeat of reliable inference.**

NimPulse keeps NVIDIA-hosted models usable in OpenCode when the network gets busy. It separates rate limits from provider congestion and local service failures, so it can respond appropriately instead of simply slowing everything down.

It is small by design: a loopback gateway, an adaptive controller, and a recovery plugin. No hidden credentials, no hosted proxy, and no magic promises.

## Why you might want it

| You see | What usually is happening | What NimPulse does |
| --- | --- | --- |
| `429 Too Many Requests` | A quota or shared limiter is under pressure | Honors provider timing and learns a cap only from repeated evidence |
| `Service temporarily overloaded` | NVIDIA capacity is temporarily constrained | Backs off without treating it as an account-rate problem |
| `router ... queue max_wait_ms` | The provider queue timed out | Uses the router's timing hint and retries before streaming |
| `ECONNREFUSED` | The local gateway is down or restarting | Recovers the native service and retries only the relevant connection failure |

The goal is not to eliminate every upstream error. The goal is **continuity without unnecessary waiting**.

## A quick look at the philosophy

- **Do not guess a safe RPM.** Learn from real traffic and provider headers.
- **Do not throttle blindly.** If even one request per minute still receives `429`, an artificial 60-second cap only adds delay; NimPulse switches to `backoff-only`.
- **Do not replay partial answers.** Once a successful response starts streaming, it is never generated again because of a later local failure.
- **Measure before optimizing.** Per-request telemetry shows local waiting, upstream TTFB, and streaming time.
- **Keep credentials out of the logs.** Authorization headers, prompts, completions, cookies, and request bodies are not written to diagnostic logs.

## Quick start

### Requirements

- Node.js **22 or newer**
- OpenCode **V2**
- An NVIDIA credential configured securely in OpenCode
- macOS, Linux with systemd user services, or Windows with Task Scheduler for the background service

### Install

```sh
git clone https://github.com/Noormohammadiazad/NimPulse.git
cd NimPulse
npm install
npm run setup
npm run doctor
```

In OpenCode, connect NVIDIA if needed:

```text
/connect
/models
```

A successful `doctor` reports `ok: true` for gateway health, service state, OpenCode routing, timeout budgets, and the recovery plugin.

## How it fits together

```text
OpenCode
   │
   ▼
NimPulse loopback gateway
   ├─ Measures real traffic
   ├─ Applies provider-aware retry and backoff
   ├─ Streams successful responses without replay
   └─ Recovers local connection failures
   │
   ▼
https://integrate.api.nvidia.com/v1
```

NimPulse is scoped **only to the `nvidia` provider** in OpenCode. It does not reroute other providers, publish your API key, or expose the listener outside loopback by default.

## The part you can measure

`/__gateway/status` exposes sanitized diagnostics, including:

- `rateWaitMs`: time spent waiting for the local adaptive controller
- `totalWaitMs`: time from admission to an upstream attempt
- `upstreamTtfbMs`: upstream time to response headers
- `streamMs`: response headers to stream completion
- `requestId`: correlation across all stages of a request

One reviewed request showed **1 ms local rate wait** alongside **28.003 s upstream TTFB** and **48.632 s streaming**. That is a sample, not an SLA: it shows why the remaining bottleneck is provider work, not local proxy overhead.

## Everyday commands

| Command | Purpose |
| --- | --- |
| `npm start` | Run the gateway in the foreground |
| `npm run setup` | Install the service and OpenCode integration |
| `npm run doctor` | Check configuration, service, routing, and health |
| `npm run service:ensure` | Start or recover the gateway only if unhealthy |
| `npm run service:restart` | Restart the native service |
| `npm run service:status` | Inspect health and native manager state |
| `npm run service:stop` | Stop the service but retain its definition |
| `npm run uninstall` | Remove integration and service, preserving unrelated settings |
| `npm test` | Run unit and integration tests |
| `npm run verify` | Run the full verification pipeline |
| `npm run test:push` | Exercise rolling history against a temporary remote |
| `npm pack --dry-run` | Inspect the publishable package |

You can also use the CLI:

```sh
nimpulse setup
nimpulse doctor
nimpulse service ensure
nimpulse configure status
```

The older `nimpace` and `nvidia-adaptive-gateway` command names remain available as compatibility aliases.

## Configuration

Edit `gateway.config.json`, then run:

```sh
npm run service:restart
```

Important defaults:

- Listener: `127.0.0.1:47831`
- NVIDIA upstream: `https://integrate.api.nvidia.com/v1`
- Gateway retry budget: 12 minutes
- OpenCode header/chunk timeout: 15 minutes
- Initial local RPM cap: none

Do not expose the listener publicly without adding authentication and network controls.

### Optional Kimi deep-work variant

This project includes an opt-in `agentic` variant for `nvidia/moonshotai/kimi-k3.1-pro`. It requests medium reasoning and caps each response at 16,384 tokens. Select `nvidia/moonshotai/kimi-k3.1-pro#agentic` in OpenCode or pass that model reference to `opencode run`. The normal model choice stays unchanged. This is a conservative starting preset for multi-step coding work, not a claim that one setting is fastest for every prompt.

## A few honest answers

**Will this make NVIDIA itself faster?**  
No. It cannot create provider capacity. It removes avoidable local waiting, retries transient failures carefully, and shows where time actually goes.

**Why not always reduce request rate?**  
Because rate limiting is only one cause of failure. Congestion and router queues need different handling from a proven account quota.

**Should every task become a subagent?**  
No. Small research is usually faster with direct tools and parallel fetches. Use subagents for substantial independent engineering work, not for every lookup.

**Which providers are covered?**  
The built-in OpenCode `nvidia` provider on this computer, unless a project, system, or managed configuration overrides it. Other providers and other applications need their own tested configuration.

**Why is the version pinned at 1.0.0?**  
The project intentionally keeps one stable version identifier. Later changes, including substantial changes, do not increment it.

## Platform service managers

| Platform | Native manager | Recovery behavior |
| --- | --- | --- |
| macOS | LaunchAgent | `KeepAlive`, throttled restart, health-checked `ensure` |
| Linux | systemd user service | `Restart=always`, health-checked `ensure` |
| Windows | Scheduled Task | At-logon trigger, failure restart settings, health-checked `ensure` |

macOS recovery has been exercised end-to-end. Platform definitions and tests cover all three operating systems; validate native Linux and Windows service-manager behavior before a tagged release.

If the recovery plugin remains configured, manually stopping the gateway is temporary: the next NVIDIA request attempts to recover it. Use `npm run uninstall` to disable the integration completely.

## For contributors

Development checks:

```sh
npm install
npm run check
npm test
npm run test:push
npm audit --omit=dev
npm pack --dry-run
```

Git operations follow [AGENTS.md](./AGENTS.md): one owner identity, one rolling root commit on `main`, and `force-with-lease` only.

Every push runs:

```sh
npm run push
```

That command performs full verification, amend or orphan rebuild, exact-SHA push, and local cleanup. **Never use a bare force push.**

This repository intentionally has **no GitHub Actions requirement**. Install only the pieces you choose with your own agent and run verification locally when you want it.

## Documentation map

- [LATENCY.md](./LATENCY.md) — TTFT, tool selection, and subagent trade-offs
- [ENGINEERING_REVIEW.md](./ENGINEERING_REVIEW.md) — benchmarks, fixes, and verification evidence
- [MIGRATION.md](./MIGRATION.md) — moving, archiving, and reinstalling
- [CONTRIBUTING.md](./CONTRIBUTING.md) — development guidance
- [SECURITY.md](./SECURITY.md) — privacy, data handling, and reporting
- [CHANGELOG.md](./CHANGELOG.md) — release notes under the pinned version

## License and independence

NimPulse is released under the [MIT License](./LICENSE). It is an independent project and is not affiliated with NVIDIA or OpenCode.

<p align="center">
  <small>Built to make slow days a little less painful.</small>
</p>
