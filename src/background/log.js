const MAX = 400;

export async function addLog(entry) {
  const { logs = [] } = await chrome.storage.local.get("logs");
  const item = { at: Date.now(), ...entry };
  const next = [item, ...logs];
  if (next.length > MAX) next.length = MAX;
  await chrome.storage.local.set({ logs: next });
  return item;
}

export async function getLogs() {
  const { logs = [] } = await chrome.storage.local.get("logs");
  return logs;
}

export async function clearLogs() {
  await chrome.storage.local.set({ logs: [] });
}
