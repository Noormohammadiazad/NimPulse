export function isConnectionRefusedMessage(message) {
  return /ECONNREFUSED|Unable to connect\.?\s*Is the computer able to access the url/i.test(String(message ?? ""));
}
