import { Plugin } from "@opencode/plugin";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isConnectionRefusedMessage } from "./recovery.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_LOCAL_SESSIONS = 4096;
const LOCAL_SESSION_TTL_MS = 60 * 60 * 1000;
const HEALTH_CACHE_MS = 1000;

export function localTitle(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join(" ")
      .replace(/\s+/gu, " ")
      .trim();
    if (!text) return undefined;
    const characters = Array.from(text);
    return characters.length > 80 ? `${characters.slice(0, 80).join("").trimEnd()}…` : text;
  }
  return undefined;
}

export default Plugin.define({
  id: "nimpulse.recovery",
  async setup(ctx) {
    const host = ctx.options.host ?? "127.0.0.1";
    const port = Number(ctx.options.port ?? 47831);
    const startupTimeoutMs = Number(ctx.options.startupTimeoutMs ?? 60000);
    const nodePath = ctx.options.nodePath ?? process.execPath;
    const healthURL = `http://${host.includes(":") ? `[${host}]` : host}:${port}/__gateway/health`;
    const localSessions = new Map();
    let recovering = null;
    let healthUntil = 0;
    let healthCheck = null;

    async function healthy() {
      if (healthUntil > Date.now()) return true;
      if (healthCheck) return healthCheck;
      healthCheck = (async () => {
        try {
          const response = await fetch(healthURL, { signal: AbortSignal.timeout(2000) });
          const body = await response.json();
          const result = response.ok && body.ok === true;
          healthUntil = result ? Date.now() + HEALTH_CACHE_MS : 0;
          return result;
        } catch {
          healthUntil = 0;
          return false;
        }
      })().finally(() => {
        healthCheck = null;
      });
      return healthCheck;
    }

    function rememberLocalSession(sessionID) {
      const now = Date.now();
      localSessions.delete(sessionID);
      localSessions.set(sessionID, now);
      while (localSessions.size > 0) {
        const [oldestID, lastSeen] = localSessions.entries().next().value;
        if (localSessions.size <= MAX_LOCAL_SESSIONS && now - lastSeen <= LOCAL_SESSION_TTL_MS) break;
        localSessions.delete(oldestID);
      }
    }

    function isLocalSession(sessionID) {
      const lastSeen = localSessions.get(sessionID);
      if (lastSeen === undefined) return false;
      const now = Date.now();
      if (now - lastSeen > LOCAL_SESSION_TTL_MS) {
        localSessions.delete(sessionID);
        return false;
      }
      localSessions.delete(sessionID);
      localSessions.set(sessionID, now);
      return true;
    }

    function runEnsure() {
      return new Promise((resolve) => {
        let finished = false;
        const child = spawn(nodePath, [path.join(projectRoot, "scripts", "service.js"), "ensure"], {
          cwd: projectRoot,
          stdio: "ignore",
          windowsHide: true,
        });
        const finish = (result) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          resolve(result);
        };
        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          finish(false);
        }, startupTimeoutMs);
        child.once("error", () => finish(false));
        child.once("exit", (code) => finish(code === 0));
      });
    }

    async function recover() {
      if (await healthy()) return true;
      if (!recovering) {
        recovering = (async () => {
          const started = await runEnsure();
          if (!started) return false;
          const deadline = Date.now() + startupTimeoutMs;
          while (Date.now() < deadline) {
            if (await healthy()) return true;
            await pause(250);
          }
          return false;
        })().finally(() => {
          recovering = null;
        });
      }
      return recovering;
    }

    function isLocalRequest(event) {
      try {
        const url = new URL(event.request.url);
        return url.protocol === "http:" && url.hostname === (host.includes(":") ? `[${host}]` : host) && url.port === String(port);
      } catch {
        return false;
      }
    }

    const requestRegistration = await ctx.session.hook("http.request", async (event) => {
      if (!isLocalRequest(event)) {
        localSessions.delete(event.sessionID);
        return;
      }
      rememberLocalSession(event.sessionID);
      await recover();
    }, { providerID: "nvidia" });

    const retryRegistration = await ctx.session.hook("retry", async (event) => {
      if (!isLocalSession(event.sessionID)) return;
      const message = event.error?.message ?? "";
      if (!isConnectionRefusedMessage(message)) return;
      if (event.attempt >= 3) {
        event.decision = { retry: false };
        return;
      }
      const recovered = await recover();
      event.decision = { retry: true, delay: recovered ? 250 : 1000 * event.attempt };
    }, { providerID: "nvidia" });

    const titleRegistration = await ctx.session.hook("title", (event) => {
      const title = localTitle(event.messages);
      if (title) event.result = title;
    }, { providerID: "nvidia" });

    return async () => {
      localSessions.clear();
      await Promise.all([
        requestRegistration.dispose(),
        retryRegistration.dispose(),
        titleRegistration.dispose(),
      ]);
    };
  },
});
