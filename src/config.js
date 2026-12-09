const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export function validateGatewayConfig(config) {
  if (!LOOPBACK_HOSTS.has(config?.listen?.host)) {
    throw new Error("listen.host must use a loopback address");
  }
  if (!Number.isInteger(config.listen.port) || config.listen.port < 1 || config.listen.port > 65535) {
    throw new Error("listen.port must be an integer from 1 to 65535");
  }

  let upstream;
  try {
    upstream = new URL(config.upstreamBaseURL);
  } catch {
    throw new Error("upstreamBaseURL must be a valid HTTPS URL");
  }
  if (upstream.protocol !== "https:") {
    throw new Error("upstreamBaseURL must use HTTPS");
  }
  if (upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error("upstreamBaseURL must not contain credentials, a query, or a fragment");
  }

  return true;
}
