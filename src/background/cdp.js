// chrome.debugger 的 Promise 封装。只有这里直接碰 chrome.debugger。
const attached = new Set();

export function isAttached(tabId) {
  return attached.has(tabId);
}

export function forget(tabId) {
  attached.delete(tabId);
}

export function attach(tabId) {
  if (attached.has(tabId)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, "1.3", () => {
      const err = chrome.runtime.lastError;
      if (!err) {
        attached.add(tabId);
        resolve();
        return;
      }

      if (/already attached/i.test(err.message)) {
        // 可能是 SW 重启后自己残留的会话，也可能是 DevTools。
        // 发一个无害命令验证：能通就是我们自己的会话。
        chrome.debugger.sendCommand(
          { tabId },
          "Runtime.evaluate",
          { expression: "1", returnByValue: true },
          (result) => {
            const probeErr = chrome.runtime.lastError;
            if (probeErr) {
              reject(
                new Error(
                  "该标签页已被其他调试器占用（通常是 DevTools），请先关闭开发者工具再试"
                )
              );
            } else {
              attached.add(tabId);
              resolve(result);
            }
          }
        );
        return;
      }

      reject(new Error("调试器连接失败：" + err.message));
    });
  });
}

export function detach(tabId) {
  if (!attached.has(tabId)) return Promise.resolve();
  return new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => {
      void chrome.runtime.lastError;
      attached.delete(tabId);
      resolve();
    });
  });
}

export function send(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (result) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(`${method} 失败：${err.message}`));
      else resolve(result);
    });
  });
}

export async function captureScreenshot(tabId) {
  try {
    await send(tabId, "Page.enable");
  } catch {
    // 部分页面不响应 Page.enable，但截图命令仍可能可用
  }
  const result = await send(tabId, "Page.captureScreenshot", {
    format: "jpeg",
    quality: 88,
    fromSurface: true,
    captureBeyondViewport: false,
  });
  if (!result?.data) throw new Error("截图失败：没有返回图片数据");
  return "data:image/jpeg;base64," + result.data;
}
