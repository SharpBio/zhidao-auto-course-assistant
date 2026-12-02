import { DEFAULT_TARGETS, normalizeTargets } from "../shared/targets.js";

const DEFAULTS = {
  enabled: true,
  dryRun: false,
  autoCorrect: true,
  autoResumeVideo: true,
  autoNext: true,
  nextSelector: "",
  catalogAuto: true,
  catalogSelector: "",
  captchaAuto: true,
  verifyDelayMs: 10000,
  scanIntervalSec: 120,
  targetPatterns: DEFAULT_TARGETS.slice(),
  llm: {
    baseUrl: "https://api.deepseek.com",
    apiKey: "",
    model: "deepseek-chat",
    temperature: 0,
    timeoutMs: 30000,
  },
};

const clone = (o) => JSON.parse(JSON.stringify(o));

function num(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function getDefaults() {
  return clone(DEFAULTS);
}

export async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  const out = clone(DEFAULTS);
  if (settings && typeof settings === "object") {
    for (const key of Object.keys(settings)) {
      if (key === "llm" && settings.llm && typeof settings.llm === "object") {
        Object.assign(out.llm, settings.llm);
      } else if (key in out) {
        out[key] = settings[key];
      }
    }
  }
  out.verifyDelayMs = num(out.verifyDelayMs, 10000, 1000, 60000);
  out.scanIntervalSec = num(out.scanIntervalSec, 120, 60, 1800);
  out.autoResumeVideo = out.autoResumeVideo !== false;
  out.autoNext = out.autoNext !== false;
  out.nextSelector = String(out.nextSelector || "").trim().slice(0, 300);
  out.catalogAuto = out.catalogAuto !== false;
  out.catalogSelector = String(out.catalogSelector || "").trim().slice(0, 300);
  out.captchaAuto = out.captchaAuto !== false;
  out.targetPatterns = normalizeTargets(
    Array.isArray(settings?.targetPatterns)
      ? settings.targetPatterns
      : DEFAULTS.targetPatterns
  );
  out.llm.timeoutMs = num(out.llm.timeoutMs, 30000, 5000, 120000);
  out.llm.temperature = num(out.llm.temperature, 0, 0, 1.5);
  out.llm.apiKey = String(out.llm.apiKey || "").trim();
  out.llm.model = String(out.llm.model || "deepseek-chat").trim();
  out.llm.baseUrl = String(out.llm.baseUrl || "").trim();
  return out;
}

export async function saveSettings(patch) {
  const cur = await getSettings();
  const next = clone(cur);
  for (const key of Object.keys(patch || {})) {
    if (key === "llm") Object.assign(next.llm, patch.llm || {});
    else if (key in next) next[key] = patch[key];
  }
  await chrome.storage.local.set({ settings: next });
  return next;
}
