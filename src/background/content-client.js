import { sleep } from "../shared/util.js";

export function sendToTab(tabId, msg) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, msg, (res) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(res);
    });
  });
}

export async function scanTab(tabId) {
  const res = await sendToTab(tabId, { type: "SCAN" });
  return res?.state || null;
}

export async function prepare(tabId, target, letter) {
  const res = await sendToTab(tabId, {
    type: "PREPARE",
    target,
    letter: letter || null,
  });
  return res || { rect: null, viewport: null };
}

/** 确保 content script 已注入（扩展安装后未刷新的标签页需要补注入） */
export async function ensureContent(tabId) {
  try {
    await sendToTab(tabId, { type: "PING" });
    return true;
  } catch {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["src/content/content.js"],
      });
      await sleep(250);
      await sendToTab(tabId, { type: "PING" });
      return true;
    } catch {
      return false;
    }
  }
}
