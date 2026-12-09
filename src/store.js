import { mkdir, readFile, rename, stat, appendFile, writeFile } from "node:fs/promises";
import path from "node:path";

const STAT_COUNTER_BY_EVENT = {
  incoming: "incoming",
  upstream_attempt: "upstreamAttempts",
  completed: "completed",
  retry_scheduled: "retries",
  rate_limit: "rateLimited",
  overloaded: "overloaded",
  queue_timeout: "queueTimeouts",
  transport_error: "transportErrors",
  failed: "failed",
};

const DEFAULT_STATS = {
  incoming: 0,
  upstreamAttempts: 0,
  completed: 0,
  retries: 0,
  rateLimited: 0,
  overloaded: 0,
  queueTimeouts: 0,
  transportErrors: 0,
  failed: 0,
  droppedLogEvents: 0,
};

export class Store {
  constructor(root, config, saved = {}) {
    this.root = root;
    this.config = config;
    this.maxRecentEvents = Math.max(0, Math.floor(Number(config.adaptive.maxRecentEvents) || 0));
    const savedStats = saved.state?.stats;
    const recentEvents = saved.state?.recentEvents;
    this.recentEventBuffer = [];
    this.recentEventsStart = 0;
    this.state = {
      version: 1,
      stats: {
        ...DEFAULT_STATS,
        ...(savedStats && typeof savedStats === "object" && !Array.isArray(savedStats) ? savedStats : {}),
      },
    };
    for (const [key, value] of Object.entries(this.state.stats)) {
      if (!Number.isSafeInteger(value) || value < 0) this.state.stats[key] = 0;
    }
    Object.defineProperty(this.state, "recentEvents", {
      enumerable: true,
      get: () => this.recentEventBuffer.slice(this.recentEventsStart),
      set: (events) => {
        const valid = Array.isArray(events) ? events.filter((event) => event && typeof event === "object") : [];
        this.recentEventBuffer = this.maxRecentEvents > 0 ? valid.slice(-this.maxRecentEvents) : [];
        this.recentEventsStart = 0;
      },
    });
    this.state.recentEvents = recentEvents;
    this.controllerSnapshot = saved.controller && typeof saved.controller === "object" && !Array.isArray(saved.controller)
      ? saved.controller
      : null;
    this.statePath = path.resolve(root, config.stateFile);
    this.logPath = path.resolve(root, config.eventLogFile);
    this.pendingEventBuffer = [];
    this.pendingEventsStart = 0;
    this.logScheduled = false;
    this.writeChain = Promise.resolve();
    this.logChain = Promise.resolve();
  }

  static async open(root, config) {
    await mkdir(path.dirname(path.resolve(root, config.stateFile)), { recursive: true });
    await mkdir(path.dirname(path.resolve(root, config.eventLogFile)), { recursive: true });
    let saved = {};
    try {
      saved = JSON.parse(await readFile(path.resolve(root, config.stateFile), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") {
        const backup = `${path.resolve(root, config.stateFile)}.invalid-${Date.now()}`;
        await rename(path.resolve(root, config.stateFile), backup).catch(() => {});
      }
    }
    return new Store(root, config, saved);
  }

  async record(type, details = {}) {
    const stats = this.state.stats;
    const counter = Object.hasOwn(STAT_COUNTER_BY_EVENT, type) ? STAT_COUNTER_BY_EVENT[type] : null;
    if (counter) stats[counter] += 1;

    const event = { timestamp: new Date().toISOString(), type, ...details };
    const recentEvents = this.recentEventBuffer;
    recentEvents.push(event);
    const overflow = recentEvents.length - this.recentEventsStart - this.maxRecentEvents;
    if (overflow > 0) this.recentEventsStart += overflow;
    // Compact only after a full retained window has aged out.
    if (this.recentEventsStart >= this.maxRecentEvents) {
      recentEvents.splice(0, this.recentEventsStart);
      this.recentEventsStart = 0;
    }
    this.appendLog(event);
  }

  get pendingEvents() {
    return this.pendingEventBuffer.slice(this.pendingEventsStart);
  }

  pendingEventCount() {
    return this.pendingEventBuffer.length - this.pendingEventsStart;
  }

  appendLog(event) {
    const pendingEvents = this.pendingEventBuffer;
    pendingEvents.push(event);
    const maximumPending = Math.max(100, this.maxRecentEvents * 2);
    const overflow = pendingEvents.length - this.pendingEventsStart - maximumPending;
    if (overflow > 0) {
      this.pendingEventsStart += overflow;
      const dropped = overflow;
      this.state.stats.droppedLogEvents += dropped;
    }
    // Keep overload drops amortized instead of shifting the whole queue per event.
    if (this.pendingEventsStart >= maximumPending) {
      pendingEvents.splice(0, this.pendingEventsStart);
      this.pendingEventsStart = 0;
    }
    if (this.logScheduled) return;
    this.logScheduled = true;
    setImmediate(() => {
      this.logScheduled = false;
      this.drainLogs();
    });
  }

  drainLogs() {
    if (this.pendingEventCount() === 0) return;
    const events = this.pendingEventBuffer.slice(this.pendingEventsStart);
    this.pendingEventBuffer.length = 0;
    this.pendingEventsStart = 0;
    this.logChain = this.logChain.catch(() => {}).then(async () => {
      try {
        const info = await stat(this.logPath).catch(() => null);
        if (info?.size > this.config.maxEventLogBytes) {
          await rename(this.logPath, `${this.logPath}.1`).catch(() => {});
        }
        const lines = events.map((event) => `${JSON.stringify(event)}\n`).join("");
        await appendFile(this.logPath, lines, { mode: 0o600 });
      } catch {
        // Logging must never interrupt model traffic.
      }
    });
  }

  async flushLogs() {
    while (this.logScheduled || this.pendingEventCount() > 0) {
      if (this.logScheduled) {
        await new Promise((resolve) => setImmediate(resolve));
      } else {
        this.drainLogs();
      }
    }
    await this.logChain;
  }

  snapshot(controller, extra = {}) {
    return {
      ...extra,
      stats: { ...this.state.stats },
      adaptive: controller.snapshot(),
      recentEvents: this.recentEventBuffer.slice(this.recentEventsStart),
    };
  }

  async flush(controller) {
    const payload = structuredClone({
      version: 1,
      updatedAt: new Date().toISOString(),
      state: this.state,
      controller: {
        state: controller.state,
        concurrency: controller.concurrency,
        quota: controller.quota,
        notBefore: controller.notBefore,
        lastReservedAttemptAt: controller.lastReservedAttemptAt,
      },
    });
    this.writeChain = this.writeChain.catch(() => {}).then(async () => {
      const temporary = `${this.statePath}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, this.statePath);
    });
    await this.writeChain;
    await this.flushLogs();
  }
}
